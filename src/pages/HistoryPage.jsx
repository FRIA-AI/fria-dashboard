import { useState, useEffect } from 'react';
import { supabase } from '../supabaseClient';

const STATUS_MAP = {
  pending: { label: 'Pendiente', bg: '#EEF1F8', color: 'var(--text-secondary)' },
  rfq_sent: { label: 'RFQs enviados', bg: '#E6EEFB', color: 'var(--accent-primary)' },
  responses_received: { label: 'Respuestas recibidas', bg: '#E6EEFB', color: 'var(--accent-primary)' },
  analysis_ready: { label: 'Análisis listo', bg: 'var(--success-bg)', color: 'var(--success-text)' },
  quoted: { label: 'Cotizado', bg: '#FFF4E5', color: '#B36B00' },
  sold: { label: 'Vendida', bg: 'var(--success-bg)', color: 'var(--success-text)' },
  cancelled: { label: 'Cancelada', bg: 'var(--alert-bg)', color: 'var(--alert-text)' },
};

function timeAgo(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'justo ahora';
  if (mins < 60) return `hace ${mins} min`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `hace ${hrs} h`;
  const days = Math.round(hrs / 24);
  if (days === 1) return 'ayer';
  return `hace ${days} días`;
}

// MXN primero, luego USD, luego otras (nunca se mezclan ni se convierten).
function currencyRank(c) {
  return c === 'MXN' ? 0 : c === 'USD' ? 1 : 2;
}

// Definidas ANTES de usarse, como const -- no dependemos de hoisting de function declarations.
const HistorialRow = ({ header, cols }) => (
  <div style={{
    display: 'grid', gridTemplateColumns: 'minmax(200px, 1.2fr) minmax(220px, 2fr) minmax(90px, 1fr) minmax(130px, 1fr) minmax(90px, 0.8fr) minmax(80px, 0.8fr) 24px',
    padding: header ? '12px 22px' : '16px 22px',
    background: '#FFFFFF',
    borderTop: header ? 'none' : '1px solid var(--border-card)',
    fontSize: header ? '11px' : '13px',
    fontWeight: header ? 600 : 400,
    color: header ? 'var(--text-secondary)' : 'var(--text-primary)',
    textTransform: header ? 'uppercase' : 'none',
    letterSpacing: header ? '.04em' : 'normal',
    alignItems: 'center',
  }}>
    {cols.map((c, i) => <div key={i}>{c}</div>)}
  </div>
);

const DetalleRow = ({ header, cols }) => (
  <div style={{
    display: 'grid', gridTemplateColumns: 'minmax(160px, 1.4fr) minmax(110px, 0.9fr) minmax(140px, 1fr) minmax(130px, 1fr) minmax(110px, 0.9fr) minmax(110px, 0.8fr)',
    padding: header ? '12px 22px' : '14px 22px',
    background: '#FFFFFF',
    borderTop: header ? 'none' : '1px solid var(--border-card)',
    fontSize: header ? '11px' : '13px',
    fontWeight: header ? 600 : 400,
    color: header ? 'var(--text-secondary)' : 'var(--text-primary)',
    textTransform: header ? 'uppercase' : 'none',
    letterSpacing: header ? '.04em' : 'normal',
    alignItems: 'center',
  }}>
    {cols.map((c, i) => <div key={i}>{c}</div>)}
  </div>
);

// Misma logica de referencia que RFQPage.jsx (tarifarios + cotizaciones
// vendidas anteriores, match bidireccional en pares, tarifario > cotizacion
// anterior por carrier). En la version beta FRIA ya no pide tarifa a los
// carriers: la tarifa de cada carrier considerado sale de aqui.
async function fetchReferenceByCarrier(quoteId, originCity, destinationCity, equipmentType) {
  const today = new Date().toISOString().slice(0, 10);
  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

  const { data: rateCardsData } = await supabase
    .from('rate_cards')
    .select('carrier_id, base_rate, valid_until, currency')
    .eq('equipment_type', equipmentType)
    .eq('is_active', true)
    .or(`valid_until.is.null,valid_until.gte.${today}`)
    .or(`and(origin_city.ilike.%${originCity}%,destination_city.ilike.%${destinationCity}%),and(origin_city.ilike.%${destinationCity}%,destination_city.ilike.%${originCity}%)`)
    .limit(50);

  const { data: historicalQuotes } = await supabase
    .from('quotes')
    .select('sell_price, sell_currency, created_at, selected_rfq_id')
    .neq('id', quoteId)
    .eq('equipment_type', equipmentType)
    .ilike('origin_city', `%${originCity}%`)
    .ilike('destination_city', `%${destinationCity}%`)
    .gte('created_at', twelveMonthsAgo.toISOString())
    .not('sell_price', 'is', null)
    .order('created_at', { ascending: false })
    .limit(50);

  const rfqIds = (historicalQuotes || []).map(q => q.selected_rfq_id).filter(Boolean);
  let carrierByRfqId = {};
  if (rfqIds.length) {
    const { data: winningRfqs } = await supabase.from('quote_rfqs').select('id, carrier_id').in('id', rfqIds);
    (winningRfqs || []).forEach(r => { carrierByRfqId[r.id] = r.carrier_id; });
  }

  // Tarifario mas barato por carrier Y moneda (no se comparan MXN con USD).
  const bestRateCardByCarrierCurrency = {};
  (rateCardsData || []).forEach(r => {
    const currency = r.currency || 'MXN';
    const key = `${r.carrier_id}|${currency}`;
    const current = bestRateCardByCarrierCurrency[key];
    if (!current || Number(r.base_rate) < Number(current.base_rate)) {
      bestRateCardByCarrierCurrency[key] = { ...r, currency };
    }
  });
  // Por carrier: la referencia principal es la de MXN si existe (si no, la
  // primera moneda disponible); las demas monedas viajan en `others`.
  const bestRateCardByCarrier = {};
  Object.values(bestRateCardByCarrierCurrency)
    .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency))
    .forEach(r => {
      if (!bestRateCardByCarrier[r.carrier_id]) bestRateCardByCarrier[r.carrier_id] = { ...r, others: [] };
      else bestRateCardByCarrier[r.carrier_id].others.push(r);
    });

  const bestHistoricalByCarrier = {};
  (historicalQuotes || []).forEach(q => {
    const carrierId = carrierByRfqId[q.selected_rfq_id];
    if (!carrierId) return;
    const current = bestHistoricalByCarrier[carrierId];
    if (!current || new Date(q.created_at) > new Date(current.created_at)) bestHistoricalByCarrier[carrierId] = { ...q, carrier_id: carrierId };
  });

  const byCarrier = {};
  Object.keys(bestRateCardByCarrier).forEach(carrierId => {
    const rc = bestRateCardByCarrier[carrierId];
    byCarrier[carrierId] = {
      source: 'tarifario', price: Number(rc.base_rate), currency: rc.currency, validUntil: rc.valid_until || null,
      others: rc.others.map(o => ({ price: Number(o.base_rate), currency: o.currency, validUntil: o.valid_until || null })),
      detail: rc.valid_until ? `Vigente hasta ${rc.valid_until}` : 'Tarifario de referencia',
    };
  });
  Object.keys(bestHistoricalByCarrier).forEach(carrierId => {
    if (byCarrier[carrierId]) return; // el tarifario ya manda si existe
    const h = bestHistoricalByCarrier[carrierId];
    byCarrier[carrierId] = { source: 'cotizacion_anterior', price: Number(h.sell_price), currency: h.sell_currency || 'MXN', detail: `Cotización de hace ${timeAgo(h.created_at)}` };
  });

  return byCarrier;
}

const ORIGIN_BADGE = {
  tarifario: { label: 'Tarifario', bg: '#EEF1F8', color: 'var(--text-secondary)' },
  cotizacion_anterior: { label: 'Cotización anterior', bg: 'var(--info-bg)', color: 'var(--info-text)' },
  // Solo cotizaciones viejas, de cuando FRIA todavia pedia tarifa por correo.
  rfq: { label: 'Cotizó el carrier', bg: 'var(--success-bg)', color: 'var(--success-text)' },
};

// Tarifa efectiva de un carrier en esta cotizacion:
// 1) respuesta real del carrier (solo cotizaciones viejas con RFQ por correo),
// 2) tarifario vigente, 3) cotizacion anterior. Si no hay ninguna -> null
// (se muestra en blanco con estatus "Sin tarifa").
function effectiveRate(r) {
  if (r.live?.status === 'responded' && r.live.quoted_rate) {
    return {
      source: 'rfq',
      price: Number(r.live.quoted_rate),
      currency: r.live.quoted_currency || 'MXN',
      validUntil: r.live.valid_until || null,
      others: [],
    };
  }
  if (r.reference) {
    return {
      source: r.reference.source,
      price: r.reference.price,
      currency: r.reference.currency || 'MXN',
      validUntil: r.reference.validUntil || null,
      others: r.reference.others || [],
    };
  }
  return null;
}

const DetalleRFQ = ({ quote, onBack, onSellQuote }) => {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState(quote.status);
  const [marking, setMarking] = useState(false);

  async function handleMarkAsSold() {
    setMarking(true);
    const { error } = await supabase.from('quotes').update({ status: 'sold' }).eq('id', quote.id);
    if (!error) setStatus('sold');
    setMarking(false);
  }

  useEffect(() => {
    async function load() {
      const { data: liveRfqs, error } = await supabase
        .from('quote_rfqs')
        .select('id, carrier_id, status, quoted_rate, quoted_currency, valid_until, transit_days, carrier_notes, carriers(name)')
        .eq('quote_id', quote.id);
      if (error) { setLoading(false); return; }

      const referenceByCarrier = await fetchReferenceByCarrier(
        quote.id, quote.origin_city, quote.destination_city, quote.equipment_type
      );

      // Nombres de carriers que solo vienen de la referencia (cotizaciones viejas sin registro por carrier)
      const liveCarrierIds = new Set((liveRfqs || []).map(r => r.carrier_id));
      const onlyReferenceIds = Object.keys(referenceByCarrier).filter(id => !liveCarrierIds.has(id));
      let referenceNames = {};
      if (onlyReferenceIds.length) {
        const { data: carriersData } = await supabase.from('carriers').select('id, name').in('id', onlyReferenceIds);
        (carriersData || []).forEach(c => { referenceNames[c.id] = c.name; });
      }

      const liveRows = (liveRfqs || []).map(r => ({
        carrierId: r.carrier_id,
        name: r.carriers?.name || 'Carrier',
        reference: referenceByCarrier[r.carrier_id] || null,
        live: r,
      }));
      const referenceOnlyRows = onlyReferenceIds.map(id => ({
        carrierId: id,
        name: referenceNames[id] || 'Carrier',
        reference: referenceByCarrier[id],
        live: null,
      }));

      // Primero los que tienen tarifa (MXN antes que USD, de menor a mayor),
      // al final los "Sin tarifa" en orden alfabetico.
      const all = [...liveRows, ...referenceOnlyRows].map(r => ({ ...r, rate: effectiveRate(r) }));
      all.sort((a, b) => {
        if (a.rate && !b.rate) return -1;
        if (!a.rate && b.rate) return 1;
        if (a.rate && b.rate) {
          const byCurrency = currencyRank(a.rate.currency) - currencyRank(b.rate.currency);
          return byCurrency !== 0 ? byCurrency : a.rate.price - b.rate.price;
        }
        return String(a.name).localeCompare(String(b.name), 'es');
      });

      setRows(all);
      setLoading(false);
    }
    load();
  }, [quote.id, quote.origin_city, quote.destination_city, quote.equipment_type]);

  return (
    <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div onClick={onBack} style={{ fontSize: '13px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
        ← Historial
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--text-primary)' }}>
          {quote.origin_city} → {quote.destination_city}
        </div>
        <div style={{ fontFamily: 'var(--mono)', fontSize: '13px', color: 'var(--text-secondary)' }}>
          {quote.quote_number} · {rows.length} carriers considerados
        </div>
      </div>

      {quote.sell_price != null && (
        <div style={{
          background: status === 'sold' ? 'var(--success-bg)' : '#FFF4E5',
          border: `1px solid ${status === 'sold' ? 'var(--success-text)' : '#B36B00'}`,
          borderRadius: 'var(--radius-lg)',
          padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        }}>
          <div>
            <div style={{ fontSize: '13px', fontWeight: 700, color: status === 'sold' ? 'var(--success-text)' : '#B36B00' }}>
              {status === 'sold' ? 'Venta cerrada' : 'Cotizado'} · ${Number(quote.sell_price).toLocaleString()} {quote.sell_currency || 'MXN'}
            </div>
            {quote.sell_pdf_generated_at && (
              <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                {status === 'sold' ? 'Cotización generada' : 'Ofertada'} el {new Date(quote.sell_pdf_generated_at).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' })}
                {status !== 'sold' && ' · el embarque todavía no está confirmado como cerrado'}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {status !== 'sold' && (
              <button onClick={handleMarkAsSold} disabled={marking} style={{
                height: '36px', padding: '0 14px', borderRadius: 'var(--radius-md)',
                background: 'var(--success-text)', color: '#FFFFFF', border: 'none',
                fontSize: '12px', fontWeight: 700, fontFamily: 'var(--font)',
                cursor: marking ? 'default' : 'pointer', opacity: marking ? 0.7 : 1, whiteSpace: 'nowrap',
              }}>
                {marking ? 'Guardando…' : 'Marcar como vendido'}
              </button>
            )}
            {quote.sell_pdf_url ? (
              <a href={quote.sell_pdf_url} target="_blank" rel="noopener noreferrer" style={{
                height: '36px', padding: '0 16px', borderRadius: 'var(--radius-md)',
                background: 'var(--accent-primary)', color: '#FFFFFF', textDecoration: 'none',
                fontSize: '12px', fontWeight: 700, fontFamily: 'var(--font)',
                display: 'flex', alignItems: 'center', whiteSpace: 'nowrap',
              }}>
                Descargar PDF
              </a>
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>PDF no disponible</span>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Cargando…</div>
      ) : rows.length === 0 ? (
        <div style={{
          background: 'var(--bg-card)', border: '1px solid var(--border-card)', borderRadius: 'var(--radius-lg)',
          padding: '48px', textAlign: 'center', fontSize: '13px', color: 'var(--text-secondary)',
        }}>
          No hay carriers registrados para esta cotización.
        </div>
      ) : (
        <div style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-card)', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
          <DetalleRow header cols={['Carrier', 'Estatus', 'Fuente', 'Tarifa', 'Vigencia', '']} />
          {rows.map((r, i) => {
            const rate = r.rate;
            const sourceBadge = rate ? ORIGIN_BADGE[rate.source] : null;
            const carrierNotes = r.live?.carrier_notes ? String(r.live.carrier_notes).trim() : '';
            const validityIsReference = !!rate && rate.source !== 'rfq' && !!rate.validUntil;
            return (
              <div key={i}>
              <DetalleRow cols={[
                <span key="name" style={{ fontWeight: 600 }}>{r.name}</span>,
                <span key="status" style={{
                  padding: '4px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: 600,
                  background: rate ? 'var(--success-bg)' : '#EEF1F8',
                  color: rate ? 'var(--success-text)' : 'var(--text-secondary)',
                }}>{rate ? 'Con tarifa' : 'Sin tarifa'}</span>,
                <span key="source">
                  {sourceBadge ? (
                    <span style={{
                      padding: '4px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: 600,
                      background: sourceBadge.bg, color: sourceBadge.color,
                    }}>{sourceBadge.label}</span>
                  ) : null}
                </span>,
                <span key="rate" style={{ fontFamily: 'var(--mono)', color: 'var(--text-primary)' }}>
                  {rate ? `$${rate.price.toLocaleString()} ${rate.currency}` : ''}
                  {(rate?.others || []).map((o, k) => (
                    <span key={k} style={{ display: 'block', fontSize: '11px', color: 'var(--text-secondary)' }}>
                      + ${o.price.toLocaleString()} {o.currency}
                    </span>
                  ))}
                </span>,
                <span key="valid" style={{ color: rate?.validUntil ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                  {rate?.validUntil ? (
                    <>
                      {rate.validUntil}
                      {validityIsReference && <span style={{ display: 'block', fontSize: '10px', color: 'var(--text-secondary)' }}>tarifario</span>}
                    </>
                  ) : ''}
                </span>,
                <span key="action">
                  {rate && onSellQuote && (
                    <button onClick={() => onSellQuote({
                      quoteNumber: quote.quote_number,
                      origin: quote.origin_city,
                      destination: quote.destination_city,
                      equipment: quote.equipment_type,
                      carrierName: r.name,
                      carrierId: r.carrierId,
                      rfqId: r.live?.id || null,
                      baseRate: rate.price,
                      currency: rate.currency,
                      validUntil: rate.validUntil,
                      transitDays: r.live?.transit_days || null,
                      quoteId: quote.id,
                      returnTo: 'history',
                    })} style={{
                      height: '30px', padding: '0 12px', borderRadius: 'var(--radius-sm)',
                      background: 'var(--accent-primary)', color: '#FFFFFF', border: 'none',
                      fontSize: '11px', fontWeight: 700, cursor: 'pointer', fontFamily: 'var(--font)',
                    }}>
                      Armar venta
                    </button>
                  )}
                </span>,
              ]} />
              {carrierNotes && (
                <div style={{
                  padding: '0 22px 12px', background: '#FFFFFF',
                  fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.5,
                }}>
                  <span style={{ fontWeight: 600 }}>Notas del carrier:</span> {carrierNotes}
                </div>
              )}
              </div>
            );
          })}
          </div>
        </div>
      )}
    </div>
  );
};

export default function HistoryPage({ user, onSellQuote }) {
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);

  useEffect(() => {
    async function load() {
      if (!user.tenantUserId) { setLoading(false); return; }

      const { data: quotesData, error: quotesError } = await supabase
        .from('quotes')
        .select('id, quote_number, origin_city, destination_city, equipment_type, status, created_at, sell_price, sell_currency, sell_pdf_url, sell_pdf_generated_at')
        .eq('requested_by', user.tenantUserId)
        .order('created_at', { ascending: false });

      if (quotesError || !quotesData) { setLoading(false); return; }

      setRows(quotesData);
      setLoading(false);
    }
    load();
  }, [user.tenantUserId]);

  const filtered = rows.filter(r => {
    if (!search) return true;
    const s = search.toLowerCase();
    return r.quote_number?.toLowerCase().includes(s)
      || r.origin_city?.toLowerCase().includes(s)
      || r.destination_city?.toLowerCase().includes(s);
  });

  if (selected) {
    return <DetalleRFQ quote={selected} onBack={() => setSelected(null)} onSellQuote={onSellQuote} />;
  }

  return (
    <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--text-primary)' }}>
        Historial de cotizaciones
      </div>

      <input
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="🔍 Buscar por ruta o número de cotización..."
        style={{
          height: '44px', maxWidth: '420px', borderRadius: 'var(--radius-md)',
          background: 'var(--bg-card)', border: '1px solid var(--border-input)',
          padding: '0 16px', fontSize: '13px', color: 'var(--text-primary)',
          outline: 'none', fontFamily: 'var(--font)',
        }}
      />

      {loading ? (
        <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Cargando…</div>
      ) : filtered.length === 0 ? (
        <div style={{
          background: 'var(--bg-card)', border: '1px solid var(--border-card)', borderRadius: 'var(--radius-lg)',
          padding: '48px', textAlign: 'center', fontSize: '13px', color: 'var(--text-secondary)',
        }}>
          {search ? 'Sin resultados para esa búsqueda.' : 'Todavía no has hecho ninguna cotización.'}
        </div>
      ) : (
        <div style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-card)', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
          <HistorialRow header cols={['Cotización', 'Ruta', 'Equipo', 'Estado', 'Monto vendido', 'Fecha', '']} />
          {filtered.map(q => {
            const st = STATUS_MAP[q.status] || STATUS_MAP.pending;
            const equipmentLabel = (q.equipment_type || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            return (
              <div key={q.id} onClick={() => setSelected(q)} style={{ cursor: 'pointer' }}>
                <HistorialRow cols={[
                  <span key="id" style={{ fontFamily: 'var(--mono)' }}>{q.quote_number}</span>,
                  <span key="lane">{q.origin_city} → {q.destination_city}</span>,
                  <span key="equip" style={{ color: 'var(--text-secondary)' }}>{equipmentLabel || '—'}</span>,
                  <span key="status" style={{
                    padding: '4px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: 600,
                    background: st.bg, color: st.color,
                  }}>{st.label}</span>,
                  <span key="rate" style={{ fontFamily: 'var(--mono)', color: q.sell_price != null ? 'var(--success-text)' : 'var(--text-secondary)' }}>
                    {q.sell_price != null ? `$${Number(q.sell_price).toLocaleString()} ${q.sell_currency || 'MXN'}` : '—'}
                  </span>,
                  <span key="date" style={{ color: 'var(--text-secondary)' }}>{timeAgo(q.created_at)}</span>,
                  <span key="chev" style={{ color: 'var(--accent-primary)' }}>›</span>,
                ]} />
              </div>
            );
          })}
          </div>
        </div>
      )}
    </div>
  );
}
