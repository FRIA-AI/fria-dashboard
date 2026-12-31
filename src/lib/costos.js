import { cityLabel } from './cityLabels';

// Costo de referencia: si hay tarifa vigente manda la vigente; si no, la ultima
// tarifa vencida (hasta 12 meses) se muestra como REFERENCIA, siempre etiquetada.
// La logica vive en la base de datos (mejor_costo_ruta / opciones_ruta).

export function fmtFecha(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${d} ${meses[m - 1]} ${y}`;
}

// Mejor costo por moneda: [{ estado: 'vigente'|'referencia', carrier, moneda, tarifa, tipo,
// sentido, hasta, anio, opciones }]. Vacio si no hay ni vigente ni referencia (12 meses).
export async function fetchMejorCosto(supabase, tenantId, origin, destination, equipment) {
  if (!tenantId || !origin || !destination || !equipment) return [];
  const { data, error } = await supabase.rpc('mejor_costo_ruta', {
    p_tenant: tenantId, p_origin: origin, p_destination: destination, p_equipment: equipment,
  });
  if (error) { console.error('[FRIA] Error en mejor_costo_ruta:', error); return []; }
  return data || [];
}

// Texto corto bajo el costo: validez (vigente) o referencia con fecha y anio.
export function costoNota(row) {
  if (!row) return null;
  const anioActual = new Date().getFullYear();
  if (row.estado === 'vigente') {
    return { texto: `Vigente hasta ${fmtFecha(row.hasta)}`, referencia: false };
  }
  const extra = row.anio < anioActual ? ` · ${anioActual} aún sin tarifas vigentes` : '';
  return { texto: `Referencia · tarifa ${row.anio}, venció ${fmtFecha(row.hasta)}${extra}`, referencia: true };
}

// Mercado: si la fila viene de una corrida anterior, se marca con su fecha.
export function mercadoNota(market) {
  if (!market || !market.es_referencia || !market.calculado_al) return null;
  return `Mercado de referencia al ${fmtFecha(market.calculado_al)}`;
}

// Referencias que NO son costo: tarifa del sentido contrario (equipos que no son contenedor de puerto)
// o de una ciudad cercana de la misma zona. Viene de referencias_ruta (nunca entra a costo, mediana ni FRAI).
// [{ tipo_ref: 'sentido_contrario'|'zona', carrier, moneda, tarifa, origen_key, destino_key, estado, hasta }]
export async function fetchReferencias(supabase, tenantId, origin, destination, equipment) {
  if (!tenantId || !origin || !destination || !equipment) return [];
  const { data, error } = await supabase.rpc('referencias_ruta', {
    p_tenant: tenantId, p_origin: origin, p_destination: destination, p_equipment: equipment,
  });
  if (error) { console.error('[FRIA] Error en referencias_ruta:', error); return []; }
  return data || [];
}

// Texto unico para toda la plataforma.
export function refEtiqueta(r) {
  const ruta = `${cityLabel(r.origen_key)} → ${cityLabel(r.destino_key)}`;
  const vencida = r.estado === 'referencia' && r.hasta ? ` · venció ${fmtFecha(r.hasta)}` : '';
  return `Costo de referencia (ej. ${ruta}), se debe reconfirmar con los carriers${vencida}`;
}
