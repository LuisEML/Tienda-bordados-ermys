// app/productos/[id]/page.tsx

import { supabase } from "@/lib/supabase";
import { notFound } from "next/navigation";
import VistaProducto from "@/app/components/VistaProducto"; 
import Link from "next/link";
import { Metadata } from "next";

type Props = {
  params: Promise<{ id: string }>;
};

// 1. METADATOS DINÁMICOS PARA SEO Y REDES SOCIALES
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const resolvedParams = await params;
  const id = resolvedParams.id;

  const { data: producto } = await supabase
    .from("productos")
    .select("nombre, descripcion, imagen_principal_url, precio_menudeo")
    .eq("id", id)
    .eq("disponible_en_linea", true) // 👈 Agregas esta validación
    .single();

  if (!producto) {
    return {
      title: "Producto no encontrado | ERMY’S",
    };
  }

  const titulo = `${producto.nombre} | Confecciones y Bordados ERMY’S`;
  const descripcion = producto.descripcion 
    ? `${producto.descripcion.slice(0, 150)}... - $${producto.precio_menudeo} MXN`
    : `Pieza artesanal única hecha a mano. Precio: $${producto.precio_menudeo} MXN.`;

  return {
    title: titulo,
    description: descripcion,
    openGraph: {
      title: titulo,
      description: descripcion,
      url: `https://www.ropatipicaermys.com.mx/productos/${id}`,
      siteName: "Confecciones y Bordados ERMY’S",
      images: [
        {
          url: producto.imagen_principal_url,
          alt: producto.nombre,
        },
      ],
      type: "article",
    },
    twitter: {
      card: "summary_large_image",
      title: titulo,
      description: descripcion,
      images: [producto.imagen_principal_url],
    },
  };
}

// 2. COMPONENTE PRINCIPAL
export default async function ProductoDetalle({ params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  const id = resolvedParams.id;


    // Traemos el producto con sus relaciones (incluyendo parent_id)
  const { data: producto, error } = await supabase
    .from("productos")
    .select(`
      *,
      categorias (
        id,
        nombre,
        parent_id,
        guia_tallas_hombre_url,
        guia_tallas_mujer_url,
        guia_tallas_ninos_url,
        guia_tallas_ninas_url,
        guia_tallas_general_url
      ),
      variaciones (*),
      imagenes_producto (*)
    `)
    .eq("id", id)
    .eq("disponible_en_linea", true)
    .single();

  if (error || !producto) {
    notFound();
  }

  // 1. Primero buscamos prendas de la misma categoría/subcategoría exacta
  const { data: mismosCatData } = await supabase
    .from("productos")
    .select(`
      id,
      nombre,
      precio_menudeo,
      imagen_principal_url,
      categorias (nombre)
    `)
    .eq("categoria_id", producto.categoria_id)
    .eq("disponible_en_linea", true)
    .neq("id", id)
    .limit(4);

  const similaresMap = new Map<string, any>();
  (mismosCatData || []).forEach((item: any) => similaresMap.set(item.id, item));

  // 2. Si faltan para llegar a 4, completamos con categorías de la misma rama (padre o hermanas)
  const categoriaActual = Array.isArray(producto.categorias)
    ? producto.categorias[0]
    : producto.categorias;

  if (similaresMap.size < 4 && producto.categoria_id) {
    const idsRama = new Set<string>();

    if (categoriaActual?.parent_id) {
      idsRama.add(String(categoriaActual.parent_id));
      const { data: hermanas } = await supabase
        .from("categorias")
        .select("id")
        .eq("parent_id", categoriaActual.parent_id);
      (hermanas || []).forEach((h: any) => idsRama.add(String(h.id)));
    } else {
      const { data: hijas } = await supabase
        .from("categorias")
        .select("id")
        .eq("parent_id", producto.categoria_id);
      (hijas || []).forEach((h: any) => idsRama.add(String(h.id)));
    }

    idsRama.delete(String(producto.categoria_id));

    if (idsRama.size > 0) {
      const { data: extrasRama } = await supabase
        .from("productos")
        .select(`
          id,
          nombre,
          precio_menudeo,
          imagen_principal_url,
          categorias (nombre)
        `)
        .in("categoria_id", Array.from(idsRama))
        .eq("disponible_en_linea", true)
        .neq("id", id)
        .limit(8);

      for (const extra of extrasRama || []) {
        if (similaresMap.size >= 4) break;
        if (!similaresMap.has(extra.id)) {
          similaresMap.set(extra.id, extra);
        }
      }
    }
  }

  const prendasSimilares = Array.from(similaresMap.values());

  // 1. Obtener el ID de "Sucursal Matriz"
  const { data: sucursalMatriz } = await supabase
    .from("sucursales")
    .select("id, nombre")
    .eq("nombre", "Sucursal Matriz")
    .maybeSingle();

  const listaVariaciones = Array.isArray(producto.variaciones) ? producto.variaciones : [];
  const variacionIds = listaVariaciones.map((v: any) => v.id).filter(Boolean);

  const mapaStockMatriz = new Map<string, number>();

  // 2. Consultar stock_sucursales solo para Sucursal Matriz
  if (sucursalMatriz?.id && variacionIds.length > 0) {
    const { data: stocksMatriz, error: errorStockMatriz } = await supabase
      .from("stock_sucursales")
      .select("variacion_id, stock")
      .eq("sucursal_id", sucursalMatriz.id)
      .in("variacion_id", variacionIds);

    if (!errorStockMatriz && stocksMatriz) {
      stocksMatriz.forEach((row: any) => {
        mapaStockMatriz.set(row.variacion_id, Number(row.stock) || 0);
      });
    }
  }

  // 3. Reemplazar el stock de cada variación por el stock real de Sucursal Matriz
  const productoConStockMatriz = {
    ...producto,
    variaciones: listaVariaciones.map((v: any) => ({
      ...v,
      stock: mapaStockMatriz.has(v.id) ? mapaStockMatriz.get(v.id)! : 0,
    })),
  };

  return (
    <main className="min-h-screen bg-stone-50 py-12 md:py-20 px-6">
      <Link 
        href="/productos" 
        className="inline-flex items-center gap-2 text-[10px] tracking-widest uppercase font-bold text-stone-400 hover:text-stone-800 transition-colors mb-8 cursor-pointer group"
      >
        <span className="transition-transform duration-200 group-hover:-translate-x-1">←</span> 
        Volver al catálogo
      </Link>
      <div className="max-w-7xl mx-auto">
        <VistaProducto producto={productoConStockMatriz} />
        {prendasSimilares && prendasSimilares.length > 0 && (
          <section className="mt-24 pt-12 border-t border-stone-200/60">
            <h2 className="font-serif text-2xl italic text-stone-800 tracking-wide mb-8">
              También te puede interesar
            </h2>
            
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-10">
              {prendasSimilares.map((item) => (
                <Link 
                  href={`/productos/${item.id}`} 
                  key={item.id}
                  className="group flex flex-col cursor-pointer"
                >
                  <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-stone-100 mb-4 shadow-2xs">
                    <img
                      src={item.imagen_principal_url}
                      alt={item.nombre}
                      className="w-full h-full object-cover transition-transform duration-500 ease-out group-hover:scale-103"
                    />
                  </div>

                  <div className="px-1">
                    <span className="text-[9px] uppercase tracking-widest font-bold text-stone-400 block mb-1">
                      {item.categorias?.nombre || "Bordado"}
                    </span>
                    <h3 className="font-serif text-base text-stone-800 tracking-wide line-clamp-1 group-hover:text-stone-600 transition-colors">
                      {item.nombre}
                    </h3>
                    <p className="font-serif text-lg text-stone-900 font-medium mt-1">
                      ${item.precio_menudeo}
                    </p>
                  </div>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
