// Mercado FRAI v2 de una ruta+equipo. Usa la funcion frai_mercado() de la base de
// datos, que busca con las mismas llaves de ciudad que los costos y devuelve la
// ultima fila v2: { frai_value, projection_low, projection_high, sources, created_at,
// currency, fx_rate }. Devuelve null cuando no hay suficiente mercado (menos de 3 datos).
export async function fetchMarketRate(supabase, originCity, destinationCity, equipmentType) {
  if (!originCity || !destinationCity || !equipmentType) return null;

  const { data, error } = await supabase.rpc('frai_mercado', {
    p_origin: originCity,
    p_destination: destinationCity,
    p_equipment: equipmentType,
  });

  if (error) { console.error('[FRIA] Error consultando frai_mercado:', error); return null; }
  return Array.isArray(data) && data.length ? data[0] : null;
}

// Cifras de MERCADO (mediana y rango) se muestran en pesos/dolares enteros. Las
// tarifas reales de los carriers NO se redondean: esas se usan para cotizar.
export function fmtMarket(value) {
  if (value == null || value === '') return '—';
  return Math.round(Number(value)).toLocaleString();
}

// % de diferencia de un precio contra la mediana de mercado. Positivo =
// arriba del mercado, negativo = abajo.
// Solo compara cuando precio y mercado estan en la misma moneda.
export function pctVsMarket(price, marketValue, priceCurrency = 'MXN', marketCurrency = 'MXN') {
  if (price == null || !marketValue) return null;
  if ((priceCurrency || 'MXN') !== (marketCurrency || 'MXN')) return null;
  return ((Number(price) / Number(marketValue)) - 1) * 100;
}
