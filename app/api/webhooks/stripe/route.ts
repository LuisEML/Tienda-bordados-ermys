import { NextResponse } from "next/server";
import { Stripe } from "stripe";
import { createClient } from "@supabase/supabase-js";
import { enviarNotificacionNuevaVenta } from "@/lib/resend";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, supabaseServiceKey);

export async function POST(req: Request) {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeSecretKey || !webhookSecret) {
    console.error("Faltan STRIPE_SECRET_KEY o STRIPE_WEBHOOK_SECRET en el entorno.");
    return NextResponse.json(
      { error: "Configuración de Stripe incompleta en el servidor." },
      { status: 500 }
    );
  }

  const stripe = new Stripe(stripeSecretKey, {
    apiVersion: "2023-10-16",
  });

  const body = await req.text();
  const signature = req.headers.get("stripe-signature")!;

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err: any) {
    console.error("Error al verificar signature del Webhook:", err.message);
    return NextResponse.json(
      { error: `Webhook Error: ${err.message}` },
      { status: 400 }
    );
  }

  // SE DISPARA CUANDO EL PAGO FUE APROBADO CON ÉXITO
  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const ordenId = session.metadata?.orden_id;

    if (ordenId) {
      const { data: ordenPrevia } = await supabase
        .from("ordenes")
        .select("estado_pago")
        .eq("id", ordenId)
        .single();

      if (ordenPrevia && ordenPrevia.estado_pago !== "pagado") {
        // 1. Cambiamos el estado de la orden en Supabase
        const { data: orden, error } = await supabase
          .from("ordenes")
          .update({ estado_pago: "pagado" })
          .eq("id", ordenId)
          .select()
          .single();

        if (error) {
          console.error("Error al actualizar la orden en Supabase:", error);
        }

        // 2. Traemos los detalles de los productos junto con su nombre
        const { data: detalles } = await supabase
          .from("detalles_orden")
          .select("*, productos(nombre)")
          .eq("orden_id", ordenId);

        // 3. Descontamos inventario en Sucursal Matriz y registramos en Kardex
        const { data: sucursalMatriz } = await supabase
          .from("sucursales")
          .select("id")
          .eq("nombre", "Sucursal Matriz")
          .maybeSingle();

        if (sucursalMatriz?.id && detalles && detalles.length > 0) {
          for (const item of detalles) {
            if (!item.variacion_id) continue;

            const { data: stockActualRow } = await supabase
              .from("stock_sucursales")
              .select("id, stock")
              .eq("sucursal_id", sucursalMatriz.id)
              .eq("variacion_id", item.variacion_id)
              .maybeSingle();

            if (stockActualRow) {
              const stockAnterior = Number(stockActualRow.stock || 0);
              const cantidadVendida = Number(item.cantidad || 0);
              const stockNuevo = Math.max(0, stockAnterior - cantidadVendida);

              await supabase
                .from("stock_sucursales")
                .update({
                  stock: stockNuevo,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", stockActualRow.id);

              await supabase.from("kardex_variaciones").insert([
                {
                  sucursal_id: sucursalMatriz.id,
                  variacion_id: item.variacion_id,
                  tipo: "SALIDA",
                  cantidad: cantidadVendida,
                  stock_anterior: stockAnterior,
                  stock_nuevo: stockNuevo,
                  motivo: `Venta Online Stripe · Orden #${String(ordenId).slice(0, 8)}`,
                },
              ]);
            }
          }
        }

        // 4. Enviamos el correo de notificación al administrador
        if (orden) {
          await enviarNotificacionNuevaVenta({
            ordenId: orden.id,
            nombreCliente: orden.nombre_cliente,
            telefono: orden.telefono,
            direccion: orden.direccion,
            ciudad: orden.ciudad,
            estado: orden.estado,
            codigoPostal: orden.codigo_postal,
            total: orden.total,
            items: (detalles || []).map((d: any) => ({
              nombre: d.productos?.nombre || `Producto #${d.producto_id}`,
              talla: d.talla,
              color: d.color,
              cantidad: d.cantidad,
              precio: d.precio_unitario,
            })),
          });
        }
      }
    }
  }

  return NextResponse.json({ received: true });
}