import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, supabaseServiceKey);

export async function POST(req: Request) {
  try {
    const { items, datosEnvio, metodoPago, costoEnvio } = await req.json();
    const origin = req.headers.get("origin");

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "El carrito está vacío" }, { status: 400 });
    }

    // =================================================================
    // 💡 PASO 0: VALIDAR STOCK EN SUCURSAL MATRIZ Y PRECIOS EN SUPABASE
    // =================================================================
    const { data: sucursalMatriz, error: errMatriz } = await supabase
      .from("sucursales")
      .select("id")
      .eq("nombre", "Sucursal Matriz")
      .maybeSingle();

    if (errMatriz || !sucursalMatriz?.id) {
      console.error("Error al buscar Sucursal Matriz:", errMatriz);
      return NextResponse.json(
        { error: "No se encontró la Sucursal Matriz configurada." },
        { status: 500 }
      );
    }

    const registrosPreliminares: any[] = [];
    const piezasPorProducto: Record<string, number> = {};

    for (const item of items) {
      const cantidadComprada = Number(item.cantidad);
      if (!cantidadComprada || cantidadComprada <= 0) {
        return NextResponse.json(
          { error: `Cantidad inválida para ${item.nombre || "un producto"}.` },
          { status: 400 }
        );
      }

      const { data: variacionDB, error: errVar } = await supabase
        .from("variaciones")
        .select("id, talla, color_nombre, precio_menudeo, precio_mayoreo, producto_id")
        .eq("id", item.id)
        .single();

      if (errVar || !variacionDB) {
        return NextResponse.json(
          { error: `La variante del producto ${item.nombre || ""} ya no está disponible.` },
          { status: 400 }
        );
      }

      const { data: productoDB, error: errProd } = await supabase
        .from("productos")
        .select("id, nombre, precio_menudeo, precio_mayoreo, cantidad_minima_mayoreo")
        .eq("id", variacionDB.producto_id)
        .single();

      if (errProd || !productoDB) {
        return NextResponse.json(
          { error: "Producto principal no encontrado." },
          { status: 400 }
        );
      }

      const { data: stockMatrizDB, error: errStock } = await supabase
        .from("stock_sucursales")
        .select("stock")
        .eq("sucursal_id", sucursalMatriz.id)
        .eq("variacion_id", variacionDB.id)
        .maybeSingle();

      if (errStock) {
        console.error("Error consultando stock_sucursales:", errStock);
        return NextResponse.json(
          { error: "Error al verificar el inventario disponible." },
          { status: 500 }
        );
      }

      const stockDisponible = Number(stockMatrizDB?.stock ?? 0);

      if (stockDisponible < cantidadComprada) {
        return NextResponse.json(
          {
            error: `Stock insuficiente para ${productoDB.nombre} (Talla: ${variacionDB.talla || "U"}). Disponibles: ${stockDisponible}`,
          },
          { status: 400 }
        );
      }

      piezasPorProducto[productoDB.id] =
        (piezasPorProducto[productoDB.id] || 0) + cantidadComprada;

      registrosPreliminares.push({
        itemOriginal: item,
        variacionDB,
        productoDB,
        cantidadComprada,
      });
    }

    const itemsValidados = registrosPreliminares.map(
      ({ itemOriginal, variacionDB, productoDB, cantidadComprada }) => {
        const minMayoreo = Number(productoDB.cantidad_minima_mayoreo || 12);
        const totalPiezasProducto = piezasPorProducto[productoDB.id] || cantidadComprada;
        const esMayoreo = totalPiezasProducto >= minMayoreo;

        let precioUnitarioReal = Number(
          variacionDB.precio_menudeo ?? productoDB.precio_menudeo
        );

        if (esMayoreo) {
          const precioMayoreoReal = Number(
            variacionDB.precio_mayoreo ?? productoDB.precio_mayoreo
          );
          if (precioMayoreoReal > 0) {
            precioUnitarioReal = precioMayoreoReal;
          }
        }

        return {
          ...itemOriginal,
          id: variacionDB.id,
          nombre: productoDB.nombre,
          cantidad: cantidadComprada,
          precio: precioUnitarioReal,
          producto_id_principal: productoDB.id,
          talla: variacionDB.talla || "U",
          color: variacionDB.color_nombre || "Único",
        };
      }
    );

    const totalProductos = itemsValidados.reduce(
      (acc: number, item: any) => acc + item.precio * item.cantidad,
      0
    );
    const totalOrden = totalProductos + Number(costoEnvio || 0);

    // =================================================================
    // 🏠 PASO 1: REGISTRAR LA ORDEN MAESTRA EN SUPABASE (Tabla: ordenes)
    // =================================================================
    const { data: nuevaOrden, error: errorOrden } = await supabase
      .from("ordenes")
      .insert([
        {
          nombre_cliente: datosEnvio?.nombre || "No especificado",
          telefono: datosEnvio?.telefono || "No especificado",
          direccion: datosEnvio?.referencias
            ? `${datosEnvio.direccion} (Ref: ${datosEnvio.referencias})`
            : datosEnvio?.direccion || "",
          ciudad: datosEnvio?.ciudad || "",
          codigo_postal: datosEnvio?.codigoPostal || "",
          estado: datosEnvio?.estado || "",
          total: totalOrden,
          metodo_pago: metodoPago,
          estado_pago: "pendiente",
        },
      ])
      .select()
      .single();

    if (errorOrden || !nuevaOrden) {
      console.error("Error al crear la orden en Supabase:", errorOrden);
      return NextResponse.json(
        { error: "No se pudo registrar la orden base." },
        { status: 500 }
      );
    }

    // =================================================================
    // 📦 PASO 2: GUARDAR LOS DETALLES DE LOS PRODUCTOS (Tabla: detalles_orden)
    // =================================================================
    const detallesProductos = itemsValidados.map((item: any) => ({
      orden_id: nuevaOrden.id,
      producto_id: item.producto_id_principal,
      variacion_id: item.id,
      cantidad: item.cantidad,
      precio_unitario: item.precio,
      talla: item.talla,
      color: item.color,
    }));

    const { error: errorDetalles } = await supabase
      .from("detalles_orden")
      .insert(detallesProductos);

    if (errorDetalles) {
      console.error("Error al guardar detalles de la orden:", errorDetalles);
      await supabase.from("ordenes").delete().eq("id", nuevaOrden.id);
      return NextResponse.json(
        { error: "No se pudieron guardar los detalles de los productos." },
        { status: 500 }
      );
    }

    // ==========================================
    // 💳 FLUJO DE STRIPE (INTEGRADO)
    // ==========================================
    if (metodoPago === "stripe") {
      if (!process.env.STRIPE_SECRET_KEY) {
        return NextResponse.json(
          { error: "Falta configurar STRIPE_SECRET_KEY en el servidor." },
          { status: 500 }
        );
      }

      const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

      const line_items = itemsValidados.map((item: any) => {
        const foto = item.imagen_url || item.imagen || "";
        const fotoLimpia = foto.replace(/[{}]/g, "").trim();

        return {
          price_data: {
            currency: "mxn",
            product_data: {
              name: `${item.nombre} - Talla: ${item.talla} / Color: ${item.color}`,
              images: fotoLimpia ? [fotoLimpia] : [],
            },
            unit_amount: Math.round(item.precio * 100),
          },
          quantity: item.cantidad,
        };
      });

      if (costoEnvio && Number(costoEnvio) > 0) {
        line_items.push({
          price_data: {
            currency: "mxn",
            product_data: {
              name: "Costo de Envío",
              images: [],
            },
            unit_amount: Math.round(Number(costoEnvio) * 100),
          },
          quantity: 1,
        });
      }

      const baseUrl =
        process.env.NEXT_PUBLIC_APP_URL ||
        origin ||
        "https://www.ropatipicaermys.com.mx";

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items,
        mode: "payment",
        metadata: {
          orden_id: nuevaOrden.id,
          nombre_cliente: datosEnvio?.nombre || "No especificado",
          telefono: datosEnvio?.telefono || "No especificado",
          direccion: `${datosEnvio?.direccion}, CP ${datosEnvio?.codigoPostal}, ${datosEnvio?.ciudad}, ${datosEnvio?.estado}`,
        },
        success_url: `${baseUrl}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/checkout`,
      });

      return NextResponse.json({ url: session.url });
    }

    // ==========================================
    // 🛒 FLUJO DE MERCADO PAGO
    // ==========================================
    if (metodoPago === "mercadopago") {
      if (!process.env.MERCADOPAGO_ACCESS_TOKEN) {
        return NextResponse.json(
          { error: "Falta configurar MERCADOPAGO_ACCESS_TOKEN en el servidor." },
          { status: 500 }
        );
      }

      const baseUrl = (
        process.env.NEXT_PUBLIC_APP_URL ||
        origin ||
        "https://www.ropatipicaermys.com.mx"
      ).replace(/\/$/, "");

      const mpItems = itemsValidados.map((item: any) => {
        const foto = item.imagen_url || item.imagen || "";
        let fotoLimpia = foto.replace(/[{}]/g, "").trim();

        if (fotoLimpia && !fotoLimpia.startsWith("http")) {
          const dominioPublico = (process.env.APP_URL || baseUrl).replace(/\/$/, "");
          const rutaFoto = fotoLimpia.startsWith("/") ? fotoLimpia : `/${fotoLimpia}`;
          fotoLimpia = `${dominioPublico}${rutaFoto}`;
        }

        const variacionTexto = [
          item.talla ? `Talla: ${item.talla}` : null,
          item.color ? `Color: ${item.color}` : null,
        ]
          .filter(Boolean)
          .join(" / ");

        const tituloCompleto = variacionTexto
          ? `${item.nombre} (${variacionTexto})`
          : String(item.nombre);

        return {
          id: String(item.id),
          title: tituloCompleto,
          description: variacionTexto || `Producto: ${item.nombre}`,
          picture_url: fotoLimpia.startsWith("https") ? fotoLimpia : undefined,
          category_id: "clothing",
          quantity: item.cantidad,
          unit_price: item.precio,
          currency_id: "MXN",
        };
      });

      if (costoEnvio && Number(costoEnvio) > 0) {
        mpItems.push({
          id: "costo-envio",
          title: "Costo de Envío",
          description: "Envío a domicilio",
          picture_url: undefined,
          category_id: "shipping",
          quantity: 1,
          unit_price: Number(costoEnvio),
          currency_id: "MXN",
        });
      }

      const responseMP = await fetch("https://api.mercadopago.com/checkout/preferences", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          items: mpItems,
          external_reference: String(nuevaOrden.id),
          statement_descriptor: "ROPA ERMYS",
          notification_url: `${baseUrl}/api/webhooks/mercadopago`,
          payer: {
            name: datosEnvio?.nombre?.trim() || "Cliente",
            phone: datosEnvio?.telefono
              ? { number: String(datosEnvio.telefono).replace(/\D/g, "") }
              : undefined,
            address: {
              street_name: datosEnvio?.direccion || undefined,
              zip_code: datosEnvio?.codigoPostal || undefined,
            },
          },
          back_urls: {
            success: `${baseUrl}/success`,
            failure: `${baseUrl}/checkout`,
            pending: `${baseUrl}/success`,
          },
          ...(baseUrl.startsWith("https://") ? { auto_return: "approved" } : {}),
          metadata: {
            orden_id: nuevaOrden.id,
            direccion_completa: `${datosEnvio?.direccion || ""}, CP ${datosEnvio?.codigoPostal || ""}, ${datosEnvio?.ciudad || ""}, ${datosEnvio?.estado || ""}`,
          },
        }),
      });

      const preference = await responseMP.json();

      if (!responseMP.ok) {
        console.error("Error Mercado Pago:", preference);
        return NextResponse.json(
          { error: preference.message || "Error en Mercado Pago" },
          { status: responseMP.status }
        );
      }

      const urlRedireccion = preference.init_point || preference.sandbox_init_point;
      return NextResponse.json({ url: urlRedireccion });
    }

    return NextResponse.json(
      { error: "Método de pago no válido." },
      { status: 400 }
    );
  } catch (err: any) {
    console.error("Error en API Checkout:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}