import { useState, useEffect } from 'react';
import { saveRFQ } from '../store';
import { supabase } from '../supabaseClient';
import { fetchMarketRate, pctVsMarket, fmtMarket } from '../lib/frai';
import { VsMarketPill, SourcesBadge } from '../components/FraiWidgets';
import { fmtFecha, mercadoNota, fetchReferencias, refEtiqueta } from '../lib/costos';

const EXAMPLES = [
  'Monterrey a Laredo, dry van, 2 unidades',
  'Veracruz a CDMX, 40HC, 1 unidad',
  'Guadalajara a Chicago, reefer, 3 unidades',
];

function timeAgo(iso) {
  const mins = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `hace ${mins} min`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `hace ${hrs} h`;
  const days = Math.round(hrs / 24);
  return `hace ${days} días`;
}

// Orden de monedas en la comparativa: MXN primero, luego USD, luego otras.
function currencyRank(c) {
  return c === 'MXN' ? 0 : c === 'USD' ? 1 : 2;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Espera a que n8n cree la fila en `quotes` (INSERT Quote1) con los campos
// ya normalizados por el LLM (origin_city/destination_city/equipment_type).
// Esto pasa temprano en el flujo -- justo despues de UNA llamada al LLM, no
// hace falta esperar a que n8n termine de registrar los carriers considerados.
async function fetchNormalizedQuote(rfqId) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, error } = await supabase
      .from('quotes')
      .select('id, origin_city, destination_city, equipment_type')
      .eq('quote_number', rfqId)
      .maybeSingle();
    if (error) console.error('[FRIA] Error buscando quotes por quote_number:', error);
    console.log(`[FRIA] Intento ${attempt + 1}/8 buscando quote_number=${rfqId}:`, data);
    if (data) return data;
    await sleep(1500);
  }
  console.warn('[FRIA] No se encontró la fila en quotes después de 8 intentos (12s).');
  return null;
}

// Tarifas VIGENTES para esta ruta/equipo. Una sola fuente de calculo para toda
// la plataforma: la funcion tarifas_vigentes_ruta de la base de datos (la misma
// que usara Chat, Home, Historial e Inteligencia de Mercado). Reglas:
//  - clave por ciudad (no por estado), una tarifa por carrier y moneda (la mas barata);
//  - solo tarifas activas y dentro de su vigencia; spot vale 30 dias si no trae vigencia;
//  - el sentido contrario cuenta SOLO para portacontenedores desde/hacia Manzanillo,
//    Veracruz, Altamira y Lazaro Cardenas, y para tarifas de aeropuerto (ida y vuelta);
//    en el resto solo se muestra como referencia;
//  - una cotizacion anterior (precio de venta) NUNCA es un costo.
async function fetchComparison(quoteId, tenantId, originCity, destinationCity, equipmentType) {
  console.log('[FRIA] Buscando comparativa para:', { quoteId, tenantId, originCity, destinationCity, equipmentType });
  if (!tenantId) {
    console.error('[FRIA] Sin tenantId en el usuario -- no se puede buscar tarifas.');
    return [];
  }

  const { data, error } = await supabase.rpc('opciones_ruta', {
    p_tenant: tenantId,
    p_origin: originCity,
    p_destination: destinationCity,
    p_equipment: equipmentType,
  });
  if (error) console.error('[FRIA] Error en opciones_ruta:', error);
  console.log('[FRIA] opciones de la ruta (vigentes + referencias):', data);

  const result = (data || []).map(r => {
    const esSpot = r.tipo === 'spot';
    const esReferencia = r.estado === 'referencia';
    const sentido = r.sentido === 'reverso' ? ' · tarifa de ida y vuelta (sentido contrario)' : '';
    const tipoTxt = esSpot ? 'Spot' : 'Tarifario';
    const detail = esReferencia
      ? `Última tarifa (${tipoTxt.toLowerCase()}) · venció ${fmtFecha(r.hasta)}${sentido}`
      : `${tipoTxt}${r.hasta ? ` · vigente hasta ${r.hasta}` : ''}${sentido}`;
    return {
      carrierId: r.carrier_id,
      name: r.carrier || 'Carrier',
      price: Number(r.tarifa),
      currency: r.moneda || 'MXN',
      source: esReferencia ? 'referencia' : (esSpot ? 'spot' : 'tarifario'),
      estado: r.estado,
      hasta: r.hasta,
      detail,
    };
  }).sort((a, b) =>
    (a.estado === 'referencia') - (b.estado === 'referencia')
    || currencyRank(a.currency) - currencyRank(b.currency)
    || a.price - b.price);

  // Referencias que NO son costo (sentido contrario / ciudad cercana): entran como 'referencia'
  // para que valgan las mismas reglas: nunca la mas economica, sin 'Armar venta', sin comparar con mercado.
  const refs = await fetchReferencias(supabase, tenantId, originCity, destinationCity, equipmentType);
  const refRows = refs.map(r => ({
    carrierId: r.carrier_id,
    name: r.carrier || 'Carrier',
    price: Number(r.tarifa),
    currency: r.moneda || 'MXN',
    source: 'referencia',
    estado: 'referencia',
    hasta: r.hasta,
    refTipo: r.tipo_ref,
    detail: refEtiqueta(r),
  })).sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency) || a.price - b.price);
  const final = [...result, ...refRows];

  console.log('[FRIA] Comparativa final (vigentes primero; referencias al final):', final);
  return final;
}

export default function RFQPage({ user, onSellQuote, result, setResult }) {
  const [message, setMessage] = useState('');
  const [status, setStatus] = useState('idle'); // idle | loading | success | error
  const [error, setError] = useState('');
  const [quota, setQuota] = useState(null); // { withinLimit, used, limit } -- null mientras carga

  useEffect(() => {
    let active = true;
    async function loadQuota() {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      try {
        const res = await fetch('/api/check-quote-limit', {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const data = await res.json();
        if (active) setQuota(data);
      } catch {
        // si falla la verificacion, no bloqueamos al usuario por un problema
        // de red -- el chequeo real al enviar es el que de verdad protege
      }
    }
    loadQuota();
    return () => { active = false; };
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!message.trim()) return;

    setStatus('loading');
    setError('');
    setResult(null);

    // Verificacion real justo antes de enviar -- no basta con el aviso que
    // se cargo al abrir la pantalla, pudo haber cambiado (otro usuario del
    // mismo tenant mando una cotizacion mientras tanto, o paso a otro mes).
    // Si la verificacion misma falla por un problema de red, se deja pasar
    // -- es un limite de negocio, no una barrera de seguridad, y bloquear
    // por un error de red seria peor que dejar pasar una cotizacion de mas.
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) {
        const res = await fetch('/api/check-quote-limit', {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const freshQuota = await res.json();
        setQuota(freshQuota);
        if (freshQuota.withinLimit === false) {
          setStatus('idle');
          setError(`Alcanzaste el límite de ${freshQuota.limit} cotizaciones de este mes en tu plan. Contacta a ventas para subir de plan.`);
          return;
        }
      }
    } catch {
      // fallo la verificacion misma -- se deja pasar, ver nota arriba
    }

    const now = new Date();
    const timestamp = now.toISOString().slice(0, 19).replace(/[-T:]/g, '');
    const suffix = user.id.slice(0, 4).toUpperCase();
    const rfqId = `FRIA-${timestamp}-${suffix}`;

    const payload = {
      Body: message,
      From: 'whatsapp:dashboard',
      ProfileName: user.name,
      UserEmail: user.email,
      UserId: user.id,
      RFQId: rfqId,
      Source: 'dashboard',
    };

    try {
      // La solicitud se manda a n8n sin esperarla (FRIA ya no contacta
      // carriers: n8n solo normaliza la ruta, crea el numero de cotizacion y
      // registra los carriers considerados). Empezamos a buscar la fila
      // normalizada de inmediato, en paralelo.
      // Pasa por /api/trigger-rfq (en vez de llamar a n8n directo) para que
      // el secreto compartido se agregue del lado del servidor -- el
      // navegador nunca lo ve.
      const { data: { session: sendSession } } = await supabase.auth.getSession();
      fetch('/api/trigger-rfq', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sendSession?.access_token}`,
        },
        body: JSON.stringify(payload),
      }).then(res => {
        console.log('[FRIA] Webhook respondió, status:', res.status, '(rfqId enviado:', rfqId, ')');
      }).catch(e => {
        console.error('[FRIA] El webhook falló o no respondió:', e);
      });

      // Una vez que n8n normalizo origen/destino/equipo, leemos esa fila real
      // y buscamos tarifarios/cotizaciones anteriores.
      const normalized = await fetchNormalizedQuote(rfqId);
      const lane = normalized ? `${normalized.origin_city} → ${normalized.destination_city}` : null;
      const comparison = normalized
        ? await fetchComparison(normalized.id, user.tenantId, normalized.origin_city, normalized.destination_city, normalized.equipment_type)
        : [];

      saveRFQ({
        id: rfqId, userName: user.name, userId: user.id, message, lane,
        timestamp: new Date().toISOString(), status: 'sent', hasAnalysis: comparison.some(c => c.price != null && c.estado !== 'referencia'),
      });

      setResult({ rfqId, lane, message, comparison, normalized });
      setStatus('success');
      setQuota(prev => prev && prev.limit !== null ? { ...prev, used: prev.used + 1, withinLimit: prev.used + 1 < prev.limit } : prev);
      setMessage('');
    } catch (err) {
      setError('No se pudo conectar con FRIA. Intenta de nuevo en un momento.');
      setStatus('error');
    }
  }

  if (result) {
    return <ComparativaView result={result} hasMarketIntel={user.planFeatures?.marketIntelligence} onNewQuote={() => { setStatus('idle'); setResult(null); }} onSellQuote={onSellQuote} />;
  }

  return (
    <div style={{
      padding: '56px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '24px',
      maxWidth: '820px', margin: '0 auto',
    }}>
      <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ fontSize: '24px', fontWeight: 700, color: 'var(--text-primary)' }}>
          Pídele una cotización a FRIA
        </div>
        <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
          Describe la ruta y el equipo en lenguaje natural — FRIA te muestra las tarifas vigentes de tus carriers y los carriers cercanos a la ruta.
        </div>
      </div>

      {quota && quota.limit !== null && (
        <div style={{
          alignSelf: 'center', display: 'flex', alignItems: 'center', gap: '8px',
          padding: '8px 16px', borderRadius: '20px', fontSize: '12.5px', fontWeight: 600,
          background: quota.withinLimit ? 'var(--bg-panel)' : 'var(--alert-bg)',
          color: quota.withinLimit ? 'var(--text-secondary)' : 'var(--alert-text)',
        }}>
          {quota.used} / {quota.limit} cotizaciones usadas este mes
          {!quota.withinLimit && ' · límite alcanzado'}
        </div>
      )}

      <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
        {EXAMPLES.map((ex, i) => (
          <button key={i} onClick={() => setMessage(ex)} style={{
            padding: '10px 16px', borderRadius: '20px', border: '1px solid var(--border-input)',
            fontSize: '13px', color: 'var(--text-tertiary)', background: 'var(--bg-card)',
            cursor: 'pointer', fontFamily: 'var(--font)',
          }}>
            {ex}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <textarea
          value={message}
          onChange={e => setMessage(e.target.value)}
          placeholder='Escribe tu solicitud, ej. "Necesito 2 dry van de Monterrey a Laredo saliendo el jueves"...'
          rows={5}
          style={{
            width: '100%', height: '150px', borderRadius: 'var(--radius-lg)',
            background: 'var(--bg-card)', border: '1px solid var(--border-input)',
            padding: '20px', fontSize: '14px', color: 'var(--text-primary)',
            resize: 'vertical', outline: 'none', lineHeight: 1.6, fontFamily: 'var(--font)',
          }}
        />

        {error && (
          <div style={{ fontSize: '13px', color: 'var(--alert-text)', textAlign: 'center' }}>{error}</div>
        )}

        <button
          type="submit"
          disabled={!message.trim() || status === 'loading' || quota?.withinLimit === false}
          style={{
            alignSelf: 'center', height: '46px', padding: '0 30px', borderRadius: 'var(--radius-md)',
            background: message.trim() && quota?.withinLimit !== false ? 'var(--accent-primary)' : 'var(--border-input)',
            color: message.trim() && quota?.withinLimit !== false ? '#FFFFFF' : 'var(--text-secondary)',
            border: 'none', fontSize: '14px', fontWeight: 700,
            cursor: message.trim() && quota?.withinLimit !== false ? 'pointer' : 'not-allowed', fontFamily: 'var(--font)',
          }}
        >
          {status === 'loading' ? 'Cotizando…' : 'Cotizar con FRIA'}
        </button>

        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', textAlign: 'center' }}>
          Enviando como <strong>{user.name}</strong>
        </div>
      </form>
    </div>
  );
}

const SOURCE_BADGE = {
  spot: { label: 'Spot', bg: 'var(--info-bg)', color: 'var(--info-text)' },
  tarifario: { label: 'Tarifario', bg: '#EEF1F8', color: 'var(--text-secondary)' },
  sin_datos: { label: 'Sin tarifa', bg: '#F5F5F5', color: 'var(--text-secondary)' },
  referencia: { label: 'Referencia', bg: '#FFF4E5', color: '#B36B00' },
};

function ComparativaView({ result, hasMarketIntel, onNewQuote, onSellQuote }) {
  const comparison = result.comparison || [];
  // "Mas economica" se marca por moneda: nunca se compara MXN contra USD.
  const cheapestByCurrency = {};
  comparison.forEach(c => {
    if (c.price == null || c.estado === 'referencia') return; // una referencia vencida nunca es la mas economica
    const cur = c.currency || 'MXN';
    if (!cheapestByCurrency[cur]) cheapestByCurrency[cur] = c;
  });
  const currenciesShown = Object.keys(cheapestByCurrency);
  const isCheapestOf = c => c.price != null && cheapestByCurrency[c.currency || 'MXN'] === c;
  const [market, setMarket] = useState(null); // null = cargando o sin dato para esta ruta+equipo
  // Carriers cercanos a la ruta que n8n registro para esta cotizacion.
  const [nearby, setNearby] = useState({ loading: true, rows: [] });

  useEffect(() => {
    let active = true;
    async function loadNearby() {
      const quoteId = result.normalized?.id;
      if (!quoteId) { setNearby({ loading: false, rows: [] }); return; }

      // n8n registra un renglon por carrier considerado (uno por uno) y, solo al
      // terminar todos, deja la cotizacion en un estado distinto de "pending".
      // Con muchos candidatos (10-15 carriers) eso tarda mas de 18 s, asi que se
      // espera hasta ~75 s y los carriers se muestran a medida que aparecen.
      const readRows = async () => {
        const { data, error } = await supabase
          .from('quote_rfqs')
          .select('carrier_id, carriers(name, contact_name, email, phone)')
          .eq('quote_id', quoteId);
        if (error) console.error('[FRIA] Error leyendo carriers considerados:', error);
        return data || [];
      };
      let finished = false;
      for (let attempt = 0; attempt < 50 && !finished; attempt++) {
        const { data: q } = await supabase.from('quotes').select('status').eq('id', quoteId).maybeSingle();
        if (!active) return;
        finished = !!q && q.status !== 'pending';
        if (!finished) {
          const partial = await readRows();
          if (!active) return;
          if (partial.length) setNearby({ loading: true, rows: partial });
          await sleep(1500);
        }
      }
      const rows = await readRows();
      if (active) setNearby({ loading: false, rows });
    }
    loadNearby();
    return () => { active = false; };
  }, [result.normalized?.id]);

  // Los que ya salen arriba con tarifa no se repiten; el resto queda "Sin tarifa".
  const carriersWithRateIds = new Set(comparison.map(c => c.carrierId).filter(Boolean));
  const withoutRate = nearby.rows
    .filter(r => !carriersWithRateIds.has(r.carrier_id))
    .map(r => ({
      carrierId: r.carrier_id,
      name: r.carriers?.name || 'Carrier',
      contactName: r.carriers?.contact_name || '',
      email: r.carriers?.email || '',
      phone: r.carriers?.phone || '',
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));

  useEffect(() => {
    let active = true;
    async function loadMarket() {
      const n = result.normalized;
      if (!n) { setMarket(null); return; }
      const m = await fetchMarketRate(supabase, n.origin_city, n.destination_city, n.equipment_type);
      if (active) setMarket(m);
    }
    loadMarket();
    return () => { active = false; };
  }, [result.normalized?.origin_city, result.normalized?.destination_city, result.normalized?.equipment_type]);

  // El mercado FRAI v2 trae su moneda; solo se compara contra tarifas en la misma moneda.
  const marketCur = market?.currency || 'MXN';
  const soloReferencias = comparison.length > 0 && comparison.every(c => c.estado === 'referencia');
  const anioActual = new Date().getFullYear();
  const anioReferencia = comparison.reduce((mx, c) => Math.max(mx, Number(String(c.hasta || '').slice(0, 4)) || 0), 0);
  const anyAboveMarket = market && comparison.some(c => {
    if (c.estado === 'referencia') return false;
    const pct = pctVsMarket(c.price, market.frai_value, c.currency, marketCur);
    return pct != null && pct > 5;
  });

  function handleSellQuote(c) {
    if (!onSellQuote) return;
    onSellQuote({
      quoteNumber: result.rfqId,
      origin: result.normalized?.origin_city || '—',
      destination: result.normalized?.destination_city || '—',
      equipment: result.normalized?.equipment_type || null,
      carrierName: c.name,
      carrierId: c.carrierId || null,
      baseRate: c.price || 0,
      currency: c.currency || 'MXN',
      validUntil: null,
      transitDays: null,
      quoteId: result.normalized?.id || null,
      returnTo: 'rfq',
    });
  }

  return (
    <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '22px' }}>
      <div style={{
        background: 'var(--bg-card)', border: '1px solid var(--border-card)', borderRadius: 'var(--radius-lg)',
        padding: '18px 22px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px',
      }}>
        <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>
          {result.lane || 'Cotización'}
          {result.normalized?.equipment_type && (
            <span style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>
              {' · '}{result.normalized.equipment_type.replace(/_/g, ' ')}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          {market && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 12px', borderRadius: '999px',
              background: 'var(--bg-panel)', border: '1px solid rgba(46,91,168,.28)',
            }}>
              <span style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--accent-primary)' }}>
                Mercado FRAI
              </span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: '12px', fontWeight: 700, color: 'var(--text-primary)' }}>
                ${fmtMarket(market.frai_value)}{marketCur !== 'MXN' ? ` ${marketCur}` : ''}
              </span>
              {mercadoNota(market) && (
                <span style={{ fontSize: '10px', color: '#B36B00' }}>{mercadoNota(market)}</span>
              )}
            </div>
          )}
          <div style={{ fontFamily: 'var(--mono)', fontSize: '12px', color: 'var(--text-secondary)' }}>
            {result.rfqId}
          </div>
        </div>
      </div>

      {anyAboveMarket && (
        <div style={{
          display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '14px 16px',
          borderRadius: 'var(--radius-lg)', background: '#FDF6E7', border: '1px solid rgba(185,138,32,.4)',
        }}>
          <span style={{
            width: '18px', height: '18px', borderRadius: '5px', background: '#B98A20', color: '#FFF',
            display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 700, flexShrink: 0,
          }}>!</span>
          <span style={{ fontSize: '12px', color: '#5A4413', lineHeight: 1.5 }}>
            Uno o más carriers cotizaron más de 5% arriba de la mediana de mercado (${fmtMarket(market.frai_value)}{marketCur !== 'MXN' ? ` ${marketCur}` : ''})
            para esta ruta y equipo — con base en <SourcesBadge pointCount={market.sources?.point_count} tenantCount={market.sources?.tenant_count} />.
          </span>
        </div>
      )}

      {soloReferencias && (
        <div style={{
          padding: '14px 16px', borderRadius: 'var(--radius-lg)', background: '#FFF4E5',
          border: '1px solid rgba(179,107,0,.35)', fontSize: '12px', color: '#6B4300', lineHeight: 1.5,
        }}>
          Ninguno de tus carriers tiene una tarifa vigente para esta ruta y equipo{anioReferencia && anioReferencia < anioActual ? ` (${anioActual} aún sin tarifas vigentes)` : ''}.
          Abajo ves costos solo como <strong>referencia</strong> (última tarifa vencida, ruta en sentido contrario o ciudad cercana): no se puede armar una venta con ellos.
          Pide una tarifa actualizada al carrier.
        </div>
      )}

      {comparison.length === 0 ? (
        <div style={{
          background: 'var(--bg-card)', border: '1px solid var(--border-card)', borderRadius: 'var(--radius-lg)',
          padding: '20px 22px', textAlign: 'center', fontSize: '13px', color: 'var(--text-secondary)',
        }}>
          Ningún carrier tiene una tarifa vigente ni una tarifa vencida reciente (últimos 12 meses) para esta ruta y equipo.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {comparison.map((c, i) => {
            const isCheapest = isCheapestOf(c);
            const badge = SOURCE_BADGE[c.source];
            return (
              <div key={i} style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
                padding: '18px 22px', borderRadius: 'var(--radius-lg)',
                background: isCheapest ? 'var(--success-bg)' : (c.estado === 'referencia' ? '#FFFBF3' : 'var(--bg-card)'),
                border: `1px solid ${isCheapest ? 'var(--success-text)' : 'var(--border-card)'}`,
                opacity: c.price == null ? 0.75 : (c.estado === 'referencia' ? 0.9 : 1),
                gap: '12px 16px',
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '15px', fontWeight: isCheapest ? 700 : 600, color: 'var(--text-primary)' }}>
                      {c.name}
                    </span>
                    <span style={{
                      padding: '2px 8px', borderRadius: '10px', fontSize: '10px', fontWeight: 700,
                      background: badge.bg, color: badge.color,
                    }}>
                      {badge.label}
                    </span>
                  </div>
                  <div style={{
                    fontSize: '12px', marginTop: '2px',
                    color: isCheapest ? 'var(--success-text)' : 'var(--text-secondary)',
                    fontWeight: isCheapest ? 600 : 400,
                  }}>
                    {isCheapest ? (currenciesShown.length > 1 ? `Más económica en ${c.currency || 'MXN'} · ` : 'Más económica · ') : ''}{c.detail}
                  </div>
                </div>
                <div style={{
                  fontFamily: 'var(--mono)', fontSize: '19px', fontWeight: 700,
                  color: isCheapest ? 'var(--success-text)' : 'var(--text-tertiary)',
                }}>
                  {c.price != null ? `$${c.price.toLocaleString()}` : '—'}
                  {c.price != null && (
                    <span style={{ fontSize: '11px', fontWeight: 600, marginLeft: '6px', color: 'var(--text-secondary)' }}>
                      {c.currency || 'MXN'}
                    </span>
                  )}
                </div>
                {market && (
                  <div style={{ minWidth: '70px', textAlign: 'center' }}>
                    {c.estado !== 'referencia' && <VsMarketPill pct={pctVsMarket(c.price, market.frai_value, c.currency, marketCur)} />}
                  </div>
                )}
                {c.price != null && c.estado !== 'referencia' && (
                  <button
                    onClick={() => handleSellQuote(c)}
                    style={{
                      height: '36px', padding: '0 16px', borderRadius: 'var(--radius-md)',
                      background: isCheapest ? 'var(--accent-primary)' : 'none',
                      border: isCheapest ? 'none' : '1px solid var(--border-input)',
                      color: isCheapest ? '#FFFFFF' : 'var(--text-primary)',
                      fontSize: '12px', fontWeight: 700, cursor: 'pointer', fontFamily: 'var(--font)',
                      whiteSpace: 'nowrap', flexShrink: 0,
                    }}
                  >
                    Armar venta →
                  </button>
                )}
              </div>
            );
          })}
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', textAlign: 'center' }}>
            {soloReferencias ? 'Costos de referencia: no se pueden usar para armar la venta.' : 'Tarifas vigentes de tus carriers — elige el carrier con el que quieras armar la venta.'}{!soloReferencias && comparison.some(c => c.estado === 'referencia') ? ' Las marcadas como referencia (tarifa vencida, sentido contrario o ciudad cercana) no se pueden usar para armar la venta y deben reconfirmarse con el carrier.' : ''}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
          Otros carriers cercanos a la ruta
          {!nearby.loading && withoutRate.length > 0 && (
            <span style={{ fontWeight: 400, color: 'var(--text-secondary)' }}> · {withoutRate.length} sin tarifa</span>
          )}
        </div>
        {nearby.loading ? (
          <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Buscando carriers cercanos…</div>
        ) : withoutRate.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            {nearby.rows.length === 0
              ? 'No se encontraron carriers registrados cerca de esta ruta para este equipo.'
              : 'Todos los carriers cercanos a la ruta ya tienen tarifa.'}
          </div>
        ) : (
          withoutRate.map((r, i) => (
            <div key={r.carrierId || i} style={{
              display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px 16px',
              padding: '14px 22px', borderRadius: 'var(--radius-lg)',
              background: 'var(--bg-card)', border: '1px solid var(--border-card)',
            }}>
              <div style={{ flex: 1, minWidth: '200px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)' }}>{r.name}</span>
                  <span style={{
                    padding: '2px 8px', borderRadius: '10px', fontSize: '10px', fontWeight: 700,
                    background: '#EEF1F8', color: 'var(--text-secondary)',
                  }}>Sin tarifa</span>
                </div>
                {(r.contactName || r.phone || r.email) && (
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '3px', display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
                    {r.contactName && <span>{r.contactName}</span>}
                    {r.phone && <span>{r.phone}</span>}
                    {r.email && (
                      <a href={`mailto:${r.email}`} style={{ color: 'var(--accent-primary)', textDecoration: 'none' }}>{r.email}</a>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      <div style={{ display: 'flex', gap: '12px' }}>
        <button onClick={onNewQuote} style={{
          height: '46px', padding: '0 20px', borderRadius: 'var(--radius-md)',
          background: 'none', border: '1px solid var(--border-input)', color: 'var(--text-primary)',
          fontSize: '13px', fontWeight: 600, cursor: 'pointer', fontFamily: 'var(--font)',
        }}>
          Nueva cotización
        </button>
      </div>

      {!hasMarketIntel && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: '20px', padding: '18px 22px',
          borderRadius: 'var(--radius-lg)', background: 'var(--bg-panel)', border: '1px solid rgba(46,91,168,.3)',
        }}>
          <svg width="120" height="46" viewBox="0 0 120 46" style={{ flexShrink: 0, opacity: 0.6 }}>
            <polyline points="0,36 20,30 40,32 60,18 80,22 100,10 120,14" fill="none" stroke="var(--accent-primary)" strokeWidth="2" />
          </svg>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>Agrega Market Intelligence</div>
            <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
              Ve benchmarks de mercado en tiempo real para esta ruta.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
