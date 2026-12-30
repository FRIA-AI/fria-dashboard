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

// Referencia por carrier. Misma fuente unica que Pricing: la funcion
// tarifas_vigentes_ruta (clave por ciudad, una tarifa por carrier y moneda,
// vigencia, spot 30 dias, reverso solo portacontenedores en 4 puertos).
//  - current: tarifa vigente HOY (cuenta como costo).
//  - expired: ultima tarifa ya vencida (solo REFERENCIA, no cuenta como costo),
//    tomada de tarifas_historico_ruta. Una cotizacion anterior (precio de
//    venta) NUNCA se usa como costo.
async function fetchReferenceByCarrier(tenantId, originCity, destinationCity, equipmentType) {
  if (!tenantId) {
    console.error('[FRIA] Sin tenantId en el usuario -- no se pueden buscar tarifas.');
    return {};
  }
  const today = new Date().toISOString().slice(0, 10);
  const args = { p_tenant: tenantId, p_origin: originCity, p_destination: destinationCity, p_equipment: equipmentType };

  const [vig, his] = await Promise.all([
    supabase.rpc('tarifas_vigentes_ruta', { ...args, p_incluir_spot: true }),
    supabase.rpc('tarifas_historico_ruta', args),
  ]);
  if (vig.error) console.error('[FRIA] Error en tarifas_vigentes_ruta:', vig.error);
  if (his.error) console.error('[FRIA] Error en tarifas_historico_ruta:', his.error);

  const byCarrier = {};
  // MXN primero: la referencia principal es la de MXN si existe; las demas
  // monedas viajan en `others`.
  [...(vig.data || [])]
    .sort((x, y) => currencyRank(x.moneda) - currencyRank(y.moneda))
    .forEach(r => {
      const item = { price: Number(r.tarifa), currency: r.moneda || 'MXN', validUntil: r.vigente_hasta || null };
      if (!byCarrier[r.carrier_id]) {
        byCarrier[r.carrier_id] = {
          name: r.carrier || 'Carrier', expired: null,
          current: { source: r.tipo === 'spot' ? 'spot' : 'tarifario', ...item, others: [] },
        };
      } else {
        byCarrier[r.carrier_id].current.others.push(item);
      }
    });

  (his.data || [])
    .filter(h => !h.vigente_hoy && h.hasta && h.hasta < today)
    .forEach(h => {
      const entry = byCarrier[h.carrier_id];
      if (entry?.current) return; // ya tiene tarifa vigente
      if (!entry || h.hasta > entry.expired.hasta) {
        byCarrier[h.carrier_id] = {
          name: h.carrier || 'Carrier', current: null,
          expired: { price: Number(h.tarifa), currency: h.moneda || 'MXN', hasta: h.hasta },
        };
      }
    });

  return byCarrier;
}

const ORIGIN_BADGE = {
  tarifario: { label: 'Tarifario', bg: '#EEF1F8', color: 'var(--text-secondary)' },
  spot: { label: 'Spot', bg: 'var(--info-bg)', color: 'var(--info-text)' },
  vencida: { label: 'Referencia vencida', bg: '#FFF4E5', color: '#B36B00' },
  // Solo cotizaciones viejas, de cuando FRIA todavia pedia tarifa por correo.
  rfq: { label: 'Cotizó el carrier', bg: 'var(--success-bg)', color: 'var(--success-text)' },
};

// Tarifa efectiva de un carrier en esta cotizacion:
// 1) respuesta real del carrier (is_test = false; las respuestas de prueba no
//    cuentan), 2) tarifa vigente hoy (misma fuente que
//    Pricing). Si no hay ninguna -> null ("Sin tarifa"); en ese caso la ultima
//    tarifa vencida, si existe, se muestra aparte como referencia.
function effectiveRate(r) {
  if (r.live?.status === 'responded' && r.live.quoted_rate && r.live.is_test === false) {
    return {
      source: 'rfq',
      price: Number(r.live.quoted_rate),
      currency: r.live.quoted_currency || 'MXN',
      validUntil: r.live.valid_until || null,
      others: [],
    };
  }
  if (r.reference?.current) {
    const c = r.reference.current;
    return {
      source: c.source,
      price: c.price,
      currency: c.currency || 'MXN',
      validUntil: c.validUntil || null,
      others: c.others || [],
    };
  }
  return null;
}

const DetalleRFQ = ({ quote, tenantId, onBack, onSellQuote }) => {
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
        .select('id, carrier_id, status, quoted_rate, quoted_currency, valid_until, transit_days, carrier_notes, is_test, carriers(name)')
        .eq('quote_id', quote.id);
      if (error) { setLoading(false); return; }

      const referenceByCarrier = await fetchReferenceByCarrier(
        tenantId, quote.origin_city, quote.destination_city, quote.equipment_type
      );

      // Carriers con tarifa vigente que no estan entre los considerados de esta cotizacion
      const liveCarrierIds = new Set((liveRfqs || []).map(r => r.carrier_id));
      const onlyReferenceIds = Object.keys(referenceByCarrier)
        .filter(id => !liveCarrierIds.has(id) && referenceByCarrier[id].current);

      const liveRows = (liveRfqs || []).map(r => ({
        carrierId: r.carrier_id,
        name: r.carriers?.name || 'Carrier',
        reference: referenceByCarrier[r.carrier_id] || null,
        live: r,
      }));
      const referenceOnlyRows = onlyReferenceIds.map(id => ({
        carrierId: id,
        name: referenceByCarrier[id].name || 'Carrier',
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
  }, [quote.id, tenantId, quote.origin_city, quote.destination_city, quote.equipment_type]);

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
            // Sin tarifa vigente: la ultima tarifa vencida (si existe) se muestra solo como referencia.
            const expired = !rate ? (r.reference?.expired || null) : null;
            const sourceBadge = rate ? ORIGIN_BADGE[rate.source] : (expired ? ORIGIN_BADGE.vencida : null);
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
                  {expired && (
                    <span style={{ color: 'var(--text-secondary)' }}>
                      ${expired.price.toLocaleString()} {expired.currency}
                    </span>
                  )}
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
                  ) : expired ? (
                    <>
                      venció {expired.hasta}
                      <span style={{ display: 'block', fontSize: '10px', color: 'var(--text-secondary)' }}>referencia, no cuenta como costo</span>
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
    return <DetalleRFQ quote={selected} tenantId={user.tenantId} onBack={() => setSelected(null)} onSellQuote={onSellQuote} />;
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
