import { useState, useEffect } from 'react';
import { supabase } from '../supabaseClient';
import { fetchMarketRate, pctVsMarket, fmtMarket } from '../lib/frai';
import { fetchMejorCosto, costoNota, mercadoNota } from '../lib/costos';
import { VsMarketPill } from '../components/FraiWidgets';

function Card({ children, style }) {
  return (
    <div style={{
      background: 'var(--bg-card)', border: '1px solid var(--border-card)',
      borderRadius: 'var(--radius-lg)', padding: 'var(--card-padding)', ...style,
    }}>
      {children}
    </div>
  );
}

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

const MONTH_LABELS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

// MXN primero, luego USD, luego otras (nunca se suman ni se convierten entre si).
function currencyRank(c) {
  return c === 'MXN' ? 0 : c === 'USD' ? 1 : 2;
}

export default function HomePage({ user }) {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({ thisMonth: null, closedCount: null, gmLines: null, accuracy: null });
  const [monthly, setMonthly] = useState([]);
  const [activity, setActivity] = useState([]);
  const [marketRoutes, setMarketRoutes] = useState([]);

  useEffect(() => {
    async function load() {
      if (!user?.tenantUserId) { setLoading(false); return; }

      const now = new Date();
      const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);

      const { data: quotesData } = await supabase
        .from('quotes')
        .select('id, origin_city, destination_city, equipment_type, created_at, status, sell_margin_value, sell_currency, sell_pdf_generated_at')
        .eq('requested_by', user.tenantUserId)
        .gte('created_at', sixMonthsAgo.toISOString())
        .order('created_at', { ascending: false });

      const quotes = quotesData || [];

      // Cotizaciones este mes (propias)
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const thisMonthQuotes = quotes.filter(q => new Date(q.created_at) >= startOfMonth);

      // Cotizaciones cerradas -- conteo real de status='sold' este mes, no un
      // estimado calculado. El cambio manual a 'sold' lo hace el vendedor
      // desde Historial cuando el embarque realmente se concreta (status
      // 'quoted' es solo que se genero el PDF de venta, no que ya cerro).
      const closedCount = thisMonthQuotes.filter(q => q.status === 'sold').length;

      // GM estimado de este mes: suma del margen (sell_margin_value, monto fijo
      // que se captura al armar la cotizacion de venta) de cada cotizacion de
      // venta generada este mes -- se fecha por el dia en que se genero la
      // cotizacion de venta (sell_pdf_generated_at), no por el dia en que se
      // creo la solicitud, y cuenta tanto las ofertadas ('quoted') como las
      // vendidas ('sold'): es una estimacion, no utilidad confirmada.
      // Se suma por moneda -- MXN y USD nunca se mezclan ni se convierten.
      const gmByCurrency = {};
      quotes
        .filter(q =>
          (q.status === 'quoted' || q.status === 'sold')
          && q.sell_margin_value != null
          && q.sell_pdf_generated_at
          && new Date(q.sell_pdf_generated_at) >= startOfMonth
        )
        .forEach(q => {
          const cur = q.sell_currency || 'MXN';
          gmByCurrency[cur] = (gmByCurrency[cur] || 0) + Number(q.sell_margin_value);
        });
      const gmLines = Object.entries(gmByCurrency)
        .sort((a, b) => currencyRank(a[0]) - currencyRank(b[0]))
        .map(([cur, amount]) => `$${Math.round(amount).toLocaleString()} ${cur}`);

      // Accuracy FRAI -- metrica global del modelo, no depende del tenant.
      // Solo se lee si is_publishable=true -- evita mostrar un numero poco
      // confiable calculado con muy pocos datos.
      const { data: reliability } = await supabase
        .from('frai_reliability')
        .select('accuracy_rate_pct, calculated_at')
        .eq('is_publishable', true)
        .order('calculated_at', { ascending: false })
        .limit(1);
      const accuracy = reliability && reliability[0] ? Number(reliability[0].accuracy_rate_pct) : null;

      setStats({
        thisMonth: thisMonthQuotes.length,
        closedCount,
        gmLines: gmLines.length ? gmLines : null,
        accuracy,
      });

      // Cotizaciones por mes -- ultimos 6 meses, propias
      const buckets = [];
      for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        buckets.push({ year: d.getFullYear(), month: d.getMonth(), label: MONTH_LABELS[d.getMonth()], value: 0 });
      }
      quotes.forEach(q => {
        const d = new Date(q.created_at);
        const bucket = buckets.find(b => b.year === d.getFullYear() && b.month === d.getMonth());
        if (bucket) bucket.value += 1;
      });
      setMonthly(buckets);

      // Actividad reciente -- ultimas cotizaciones propias
      setActivity(quotes.slice(0, 4).map(q => ({
        title: 'Cotización realizada',
        detail: `${q.origin_city} → ${q.destination_city} · ${timeAgo(q.created_at)}`,
      })));

      // Tus rutas vs mercado -- las rutas que cotizaste en los ultimos 90 dias
      // (ruta+equipo), con tu mejor costo vigente en Tarifarios para esa ruta,
      // comparado contra la mediana de FRAI de esa misma ruta. FRAI esta en
      // MXN, asi que solo se consideran tarifas en MXN.
      const ninetyDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 90);
      const recentQuotes = quotes.filter(q => new Date(q.created_at) >= ninetyDaysAgo && q.equipment_type);
      const lanesSeen = {};
      const candidateLanes = [];
      recentQuotes.forEach(q => {
        const key = `${q.origin_city}|${q.destination_city}|${q.equipment_type}`;
        if (lanesSeen[key] || candidateLanes.length >= 8) return;
        lanesSeen[key] = true;
        candidateLanes.push({ origin_city: q.origin_city, destination_city: q.destination_city, equipment_type: q.equipment_type });
      });
      // Mejor costo = el de la funcion unica mejor_costo_ruta (la misma que Chat e
      // Inteligencia de Mercado): vigente si existe; si no, la ultima tarifa vencida
      // (hasta 12 meses) como REFERENCIA, siempre etiquetada. Solo MXN en esta tabla.
      const lanesWithCost = (await Promise.all(candidateLanes.map(async lane => {
        const filas = await fetchMejorCosto(supabase, user.tenantId, lane.origin_city, lane.destination_city, lane.equipment_type);
        const mxn = filas.find(r => (r.moneda || 'MXN') === 'MXN');
        if (!mxn) return null;
        return { ...lane, bestPrice: Number(mxn.tarifa), costo: mxn };
      }))).filter(Boolean).slice(0, 5);
      const withMarket = await Promise.all(lanesWithCost.map(async lane => {
        const market = await fetchMarketRate(supabase, lane.origin_city, lane.destination_city, lane.equipment_type);
        return { ...lane, market };
      }));
      setMarketRoutes(withMarket);

      setLoading(false);
    }
    load();
  }, [user?.tenantUserId, user?.tenantId]);

  const today = new Date().toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const firstName = (user?.name || '').split(' ')[0] || '';
  const maxValue = Math.max(...monthly.map(m => m.value), 1);

  const STATS_DISPLAY = [
    { label: 'Tus cotizaciones este mes', value: stats.thisMonth ?? '—' },
    { label: 'Tus cotizaciones cerradas', value: stats.closedCount ?? '—', success: true },
    { label: 'Tu GM estimado este mes', lines: stats.gmLines, success: true },
    { label: 'Accuracy FRAI', value: stats.accuracy != null ? `${stats.accuracy}%` : '—' },
  ];

  return (
    <div style={{
      padding: `var(--content-padding-top) var(--page-pad-x) var(--content-padding-bottom)`,
      display: 'flex', flexDirection: 'column', gap: '28px',
    }}>
      <div>
        <div style={{ fontSize: '24px', fontWeight: 700, color: 'var(--text-primary)' }}>
          Buenas tardes, {firstName}
        </div>
        <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px', textTransform: 'capitalize' }}>
          {today}
        </div>
      </div>

      {loading ? (
        <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Cargando…</div>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'var(--grid-4col)', gap: 'var(--card-gap)' }}>
            {STATS_DISPLAY.map(s => (
              <Card key={s.label} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ fontSize: '11px', fontWeight: 600, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>
                  {s.label}
                </div>
                {s.lines !== undefined ? (
                  // Tarjeta con una linea por moneda (GM): nunca se mezclan MXN y USD.
                  <div style={{
                    fontFamily: 'var(--mono)', fontWeight: 700,
                    fontSize: s.lines && s.lines.length > 1 ? '20px' : '28px',
                    color: s.lines && s.success ? 'var(--success-text)' : 'var(--text-primary)',
                    display: 'flex', flexDirection: 'column', gap: '2px',
                  }}>
                    {s.lines ? s.lines.map(line => <div key={line}>{line}</div>) : '—'}
                  </div>
                ) : (
                  <div style={{
                    fontFamily: 'var(--mono)', fontSize: '28px', fontWeight: 700,
                    color: s.success && s.value !== '—' ? 'var(--success-text)' : 'var(--text-primary)',
                  }}>
                    {s.value}
                  </div>
                )}
              </Card>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'var(--grid-2col)', gap: 'var(--card-gap)' }}>
            <Card style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>Cotizaciones por mes</div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: '16px', height: '120px', padding: '0 4px' }}>
                {monthly.map(m => {
                  const isMax = m.value === maxValue && m.value > 0;
                  return (
                    <div key={`${m.year}-${m.month}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', flex: 1 }}>
                      <div style={{
                        fontFamily: 'var(--mono)', fontSize: '11px',
                        color: isMax ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}>
                        {m.value}
                      </div>
                      <div style={{
                        width: '100%', height: `${Math.max(2, (m.value / maxValue) * 100)}px`,
                        borderRadius: '5px 5px 0 0',
                        background: isMax ? 'var(--accent-logo)' : 'var(--accent-primary)',
                      }} />
                      <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>{m.label}</div>
                    </div>
                  );
                })}
              </div>
            </Card>

            <Card style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>Actividad reciente</div>
              {activity.length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Todavía no has hecho ninguna cotización.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {activity.map((a, i) => (
                    <div key={i} style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                      <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--accent-primary)', marginTop: '6px', flexShrink: 0 }} />
                      <div>
                        <div style={{ fontSize: '13px', color: 'var(--text-primary)', fontWeight: 600 }}>{a.title}</div>
                        <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{a.detail}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>

          {marketRoutes.length > 0 && (
            <Card style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>Tus rutas vs mercado</div>
              <div style={{ overflowX: 'auto' }}>
              <div style={{ minWidth: '520px', display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr 1fr 0.9fr', padding: '0 4px', fontSize: '11px', fontWeight: 600, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>
                <div>Ruta</div><div>Tu mejor costo</div><div>Mediana mercado</div><div>Diferencia</div><div>Datos</div>
              </div>
              {marketRoutes.map((r, i) => {
                const equipLabel = (r.equipment_type || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
                const pct = r.market ? pctVsMarket(r.bestPrice, r.market.frai_value, 'MXN', r.market.currency) : null;
                return (
                  <div key={i} style={{
                    minWidth: '520px', display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr 1fr 0.9fr', padding: '10px 4px',
                    borderTop: '1px solid var(--border-card)', fontSize: '13px', alignItems: 'center',
                  }}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{r.origin_city} → {r.destination_city}</div>
                      <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>{equipLabel}</div>
                    </div>
                    <div>
                      <div style={{ fontFamily: 'var(--mono)' }}>${r.bestPrice.toLocaleString()}</div>
                      {(() => {
                        const n = costoNota(r.costo);
                        return n ? (
                          <div style={{ fontSize: '10px', lineHeight: 1.35, marginTop: '2px', color: n.referencia ? '#B36B00' : 'var(--text-secondary)' }}>
                            {n.texto}
                          </div>
                        ) : null;
                      })()}
                    </div>
                    <div style={{ fontFamily: 'var(--mono)', color: 'var(--text-secondary)' }}>
                      {r.market ? `$${fmtMarket(r.market.frai_value)}${r.market.currency && r.market.currency !== 'MXN' ? ' ' + r.market.currency : ''}` : '—'}
                      {mercadoNota(r.market) && (
                        <div style={{ fontSize: '10px', lineHeight: 1.35, marginTop: '2px', color: '#B36B00', fontFamily: 'var(--font)' }}>
                          {mercadoNota(r.market)}
                        </div>
                      )}
                    </div>
                    <div><VsMarketPill pct={pct} /></div>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                      {r.market?.sources ? `${r.market.sources.point_count} · ${r.market.sources.tenant_count}f` : 'Sin mercado'}
                    </div>
                  </div>
                );
              })}
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
