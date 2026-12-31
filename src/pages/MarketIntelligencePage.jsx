import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../supabaseClient';
import { cityLabel } from '../lib/cityLabels';
import { fmtMarket } from '../lib/frai';
import { fmtFecha, costoNota, fetchReferencias, refEtiqueta } from '../lib/costos';
import MercadoSerieChart from '../components/MercadoSerieChart';
import {
  SourcesBadge, MarketStatCard, RangePositionBar, OptionsVsMedianBars, Phase2Frame,
} from '../components/FraiWidgets';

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

function equipLabel(e) {
  return (e || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
// Cifras de mercado: enteros. Tarifas propias (tu mejor costo): tal cual.
function money(v, cur) {
  return `$${fmtMarket(v)}${cur && cur !== 'MXN' ? ' ' + cur : ''}`;
}
function moneyExact(v, cur) {
  return `$${Number(v).toLocaleString()}${cur && cur !== 'MXN' ? ' ' + cur : ''}`;
}
function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });
}

const TRow = ({ header, cols, widths }) => (
  <div style={{
    display: 'grid', gridTemplateColumns: widths || '1.5fr .8fr 1fr 1.25fr .7fr .7fr .9fr',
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

export default function MarketIntelligencePage({ user }) {
  const [loading, setLoading] = useState(true);
  const [miPlan, setMiPlan] = useState(null);
  const [allRoutes, setAllRoutes] = useState([]);
  const [selectedOrigin, setSelectedOrigin] = useState('');
  const [selectedDestination, setSelectedDestination] = useState('');
  const [selectedEquipment, setSelectedEquipment] = useState('');
  const [ownOptions, setOwnOptions] = useState([]);
  const [refs, setRefs] = useState([]);

  useEffect(() => {
    async function load() {
      const { data: tenantData, error: tenantError } = await supabase
        .from('tenants').select('mi_plan').maybeSingle();
      const plan = tenantError ? null : (tenantData?.mi_plan || 'none');
      setMiPlan(plan);
      if (!plan || plan === 'none') { setLoading(false); return; }

      // Ultima fila FRAI v2 de cada ruta+equipo (hasta 12 meses). Una ruta que hoy
      // no tiene 3 datos vigentes sigue visible como mercado de REFERENCIA.
      const { data: fraiData, error: fraiError } = await supabase.rpc('frai_mercado_rutas');
      if (fraiError) console.error('[FRIA] Error en frai_mercado_rutas:', fraiError);

      const latestByLane = {};
      (fraiData || []).forEach(r => {
        const key = `${r.origin_city}|${r.destination_city}|${r.equipment_type}`;
        if (!latestByLane[key]) latestByLane[key] = r;
      });
      const routes = Object.entries(latestByLane).map(([key, r]) => ({ key, ...r }))
        .sort((a, b) => (b.sources?.point_count || 0) - (a.sources?.point_count || 0));
      setAllRoutes(routes);
      if (routes.length) {
        setSelectedOrigin(routes[0].origin_city);
        setSelectedDestination(routes[0].destination_city);
        setSelectedEquipment(routes[0].equipment_type);
      }

      setLoading(false);
    }
    load();
  }, [user?.tenantUserId]);

  const selected = allRoutes.find(r =>
    r.origin_city === selectedOrigin && r.destination_city === selectedDestination && r.equipment_type === selectedEquipment
  );

  // Listas para cada uno de los 3 campos -- cada una se recorta segun lo que
  // ya se eligio antes (Destino solo muestra pares reales con el Origen
  // elegido; Equipo solo muestra los que existen para ese Origen+Destino).
  const uniqueOrigins = useMemo(() => {
    const set = new Set(allRoutes.map(r => r.origin_city));
    return [...set].sort((a, b) => cityLabel(a).localeCompare(cityLabel(b)));
  }, [allRoutes]);

  const destinationOptions = useMemo(() => {
    const set = new Set(allRoutes.filter(r => r.origin_city === selectedOrigin).map(r => r.destination_city));
    return [...set].sort((a, b) => cityLabel(a).localeCompare(cityLabel(b)));
  }, [allRoutes, selectedOrigin]);

  const equipmentOptions = useMemo(() => {
    const set = new Set(allRoutes.filter(r => r.origin_city === selectedOrigin && r.destination_city === selectedDestination).map(r => r.equipment_type));
    return [...set].sort((a, b) => equipLabel(a).localeCompare(equipLabel(b)));
  }, [allRoutes, selectedOrigin, selectedDestination]);

  // Al cambiar Origen, Destino y Equipo se reacomodan al primer valor real
  // disponible para la nueva combinacion -- para nunca dejar seleccionada
  // una pareja que no existe en los datos.
  function handleOriginChange(newOrigin) {
    setSelectedOrigin(newOrigin);
    const dests = [...new Set(allRoutes.filter(r => r.origin_city === newOrigin).map(r => r.destination_city))];
    const newDest = dests[0] || '';
    setSelectedDestination(newDest);
    const eqs = [...new Set(allRoutes.filter(r => r.origin_city === newOrigin && r.destination_city === newDest).map(r => r.equipment_type))];
    setSelectedEquipment(eqs[0] || '');
  }

  function handleDestinationChange(newDest) {
    setSelectedDestination(newDest);
    const eqs = [...new Set(allRoutes.filter(r => r.origin_city === selectedOrigin && r.destination_city === newDest).map(r => r.equipment_type))];
    setSelectedEquipment(eqs[0] || '');
  }

  useEffect(() => {
    async function loadOwn() {
      if (!selected || !user?.tenantId) { setOwnOptions([]); return; }
      const { data, error } = await supabase.rpc('opciones_ruta', {
        p_tenant: user.tenantId,
        p_origin: selected.origin_city,
        p_destination: selected.destination_city,
        p_equipment: selected.equipment_type,
      });
      if (error) { console.error('[FRIA] Error en opciones_ruta (MI):', error); setOwnOptions([]); return; }
      const cur = selected.currency || 'MXN';
      // Misma moneda que el mercado. Si hay alguna vigente, solo vigentes; si no, referencias.
      const enMoneda = (data || []).filter(r => (r.moneda || 'MXN') === cur && r.tarifa != null);
      const estado = enMoneda.some(r => r.estado === 'vigente') ? 'vigente' : 'referencia';
      setOwnOptions(enMoneda
        .filter(r => r.estado === estado)
        .map(r => ({ name: r.carrier || 'Carrier', price: Number(r.tarifa), estado: r.estado, hasta: r.hasta })));
    }
    loadOwn();
  }, [selectedOrigin, selectedDestination, selectedEquipment, allRoutes, user?.tenantId]);

  // Costos de referencia (sentido contrario / ciudad cercana): solo se muestran, nunca cuentan como costo
  useEffect(() => {
    let vivo = true;
    async function loadRefs() {
      if (!selected || !user?.tenantId) { setRefs([]); return; }
      const data = await fetchReferencias(supabase, user.tenantId, selected.origin_city, selected.destination_city, selected.equipment_type);
      if (!vivo) return;
      const cur = selected.currency || 'MXN';
      setRefs((data || []).filter(r => (r.moneda || 'MXN') === cur && r.tarifa != null));
    }
    loadRefs();
    return () => { vivo = false; };
  }, [selectedOrigin, selectedDestination, selectedEquipment, allRoutes, user?.tenantId]);

  const bestOwnPrice = ownOptions.length ? Math.min(...ownOptions.map(o => o.price)) : null;
  const bestOwnCarrier = ownOptions.find(o => o.price === bestOwnPrice);
  const ownNota = bestOwnCarrier
    ? costoNota({ estado: bestOwnCarrier.estado, hasta: bestOwnCarrier.hasta, anio: Number(String(bestOwnCarrier.hasta).slice(0, 4)) })
    : null;
  const ownEsReferencia = ownOptions.length > 0 && ownOptions[0].estado === 'referencia';
  const pctVsMedian = useMemo(() => {
    if (bestOwnPrice == null || !selected?.frai_value) return null;
    return ((bestOwnPrice / Number(selected.frai_value)) - 1) * 100;
  }, [bestOwnPrice, selected]);

  if (loading) {
    return <div style={{ padding: '48px var(--page-pad-x)', fontSize: '13px', color: 'var(--text-secondary)' }}>Cargando…</div>;
  }

  if (!miPlan || miPlan === 'none') {
    return (
      <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', justifyContent: 'center' }}>
        <Card style={{ maxWidth: '880px', width: '100%', padding: '48px 40px', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '18px', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: '3px', height: '26px' }}>
            {[0.4, 0.65, 1, 0.8, 0.55].map((h, i) => (
              <div key={i} style={{ width: '6px', height: `${h * 100}%`, borderRadius: '1px', background: 'var(--accent-primary)' }} />
            ))}
          </div>
          <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--text-primary)' }}>
            Inteligencia de Mercado es un plan superior
          </div>
          <div style={{ fontSize: '14px', color: 'var(--text-secondary)', maxWidth: '520px', lineHeight: 1.6 }}>
            Rango real de mercado por ruta y equipo, comparado contra tus propias cotizaciones — calculado con
            tarifas vigentes de carriers de toda la red de FRIA.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'var(--grid-3col)', gap: '14px', width: '100%', marginTop: '10px' }}>
            {[
              ['Mediana y rango real', 'Sabe si tu tarifa está dentro de mercado antes de cerrar.'],
              ['Comparativa por carrier', 'Tus propias cotizaciones contra la mediana, lado a lado.'],
              ['Tendencia semanal', 'Fase 2 — cómo se mueve el mercado con el tiempo.'],
            ].map(([t, d], i) => (
              <div key={i} style={{ textAlign: 'left', padding: '16px 18px', border: '1px solid var(--border-card)', borderRadius: 'var(--radius-md)', background: 'var(--bg-panel)' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>{t}</div>
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '5px' }}>{d}</div>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: '12px', marginTop: '14px' }}>
            <button style={{
              height: '42px', padding: '0 22px', borderRadius: 'var(--radius-md)', background: 'var(--accent-primary)',
              color: '#FFFFFF', border: 'none', fontSize: '13px', fontWeight: 700, cursor: 'pointer', fontFamily: 'var(--font)',
            }}>
              Ver planes
            </button>
            <a href="mailto:adolfo.romero@friaai.com" style={{
              height: '42px', padding: '0 22px', borderRadius: 'var(--radius-md)', background: 'none',
              border: '1px solid var(--border-input)', color: 'var(--text-primary)', fontSize: '13px', fontWeight: 600,
              display: 'flex', alignItems: 'center', textDecoration: 'none',
            }}>
              Hablar con ventas
            </a>
          </div>
        </Card>
      </div>
    );
  }

  if (allRoutes.length === 0) {
    return (
      <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--text-primary)' }}>Inteligencia de Mercado</div>
        <Card style={{ textAlign: 'center', padding: '48px', fontSize: '13px', color: 'var(--text-secondary)' }}>
          Todavía no hay ninguna ruta con suficientes tarifas vigentes (mínimo 3) para
          publicar un rango de mercado. Esto se actualiza cada semana.
        </Card>
      </div>
    );
  }

  return (
    <div style={{ padding: '48px var(--page-pad-x)', display: 'flex', flexDirection: 'column', gap: '22px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '14px' }}>
        <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--text-primary)' }}>Inteligencia de Mercado</div>
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: '10px', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '4px', textTransform: 'uppercase', letterSpacing: '.04em' }}>Origen</div>
            <select value={selectedOrigin} onChange={e => handleOriginChange(e.target.value)} style={{
              height: '38px', borderRadius: 'var(--radius-md)', background: 'var(--bg-card)',
              border: '1px solid var(--border-input)', padding: '0 12px', fontSize: '13px',
              color: 'var(--text-primary)', fontFamily: 'var(--font)', minWidth: '160px',
            }}>
              {uniqueOrigins.map(o => <option key={o} value={o}>{cityLabel(o)}</option>)}
            </select>
          </div>
          <div>
            <div style={{ fontSize: '10px', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '4px', textTransform: 'uppercase', letterSpacing: '.04em' }}>Destino</div>
            <select value={selectedDestination} onChange={e => handleDestinationChange(e.target.value)} style={{
              height: '38px', borderRadius: 'var(--radius-md)', background: 'var(--bg-card)',
              border: '1px solid var(--border-input)', padding: '0 12px', fontSize: '13px',
              color: 'var(--text-primary)', fontFamily: 'var(--font)', minWidth: '160px',
            }}>
              {destinationOptions.map(d => <option key={d} value={d}>{cityLabel(d)}</option>)}
            </select>
          </div>
          <div>
            <div style={{ fontSize: '10px', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '4px', textTransform: 'uppercase', letterSpacing: '.04em' }}>Equipo</div>
            <select value={selectedEquipment} onChange={e => setSelectedEquipment(e.target.value)} style={{
              height: '38px', borderRadius: 'var(--radius-md)', background: 'var(--bg-card)',
              border: '1px solid var(--border-input)', padding: '0 12px', fontSize: '13px',
              color: 'var(--text-primary)', fontFamily: 'var(--font)', minWidth: '160px',
            }}>
              {equipmentOptions.map(eq => <option key={eq} value={eq}>{equipLabel(eq)}</option>)}
            </select>
          </div>
        </div>
      </div>

      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px',
        padding: '12px 18px', borderRadius: 'var(--radius-md)', background: 'var(--bg-panel)', border: '1px solid var(--border-card)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
          <SourcesBadge pointCount={selected?.sources?.point_count} tenantCount={selected?.sources?.tenant_count} />
          <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            Moneda <strong style={{ fontFamily: 'var(--mono)', color: 'var(--text-primary)' }}>{selected?.currency || '—'}</strong>
            {selected?.sources?.mxn_points > 0 && selected?.sources?.usd_points > 0
              ? ` · datos en la otra moneda convertidos a TC ${selected.fx_rate}` : ''}
          </span>
          {selected?.es_referencia ? (
            <span style={{ fontSize: '12px', fontWeight: 600, color: '#B36B00' }}>
              Mercado de referencia al {fmtFecha(selected.calculado_al)} · hoy no hay suficientes tarifas vigentes en esta ruta
            </span>
          ) : (
            <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
              Actualizado {fmtDate(selected?.created_at)} · corre cada lunes
            </span>
          )}
        </div>
        <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
          Nunca se muestra de qué empresa viene cada dato.
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'var(--mi-hero-grid)', gap: '16px' }}>
        <MarketStatCard
          label="Mediana de mercado"
          value={selected ? money(selected.frai_value, selected.currency) : '—'}
          tone="accent"
        />
        <MarketStatCard
          label="Rango observado"
          value={selected ? `${money(selected.projection_low, selected.currency)} – ${money(selected.projection_high, selected.currency)}` : '—'}
          sub="P25–P75 es fase 2, hoy es mín–máx"
          size={22}
        />
        <MarketStatCard
          label={ownEsReferencia ? 'Tu mejor costo (referencia)' : 'Tu mejor costo'}
          value={bestOwnPrice != null ? moneyExact(bestOwnPrice, selected?.currency) : 'Sin tarifas vigentes ni referencia reciente'}
          sub={bestOwnCarrier ? `${bestOwnCarrier.name}${pctVsMedian != null ? ` · ${pctVsMedian < 0 ? '−' : '+'}${Math.abs(pctVsMedian).toFixed(1)}% vs mediana` : ''}${ownNota ? ` · ${ownNota.texto}` : ''}` : null}
          tone={bestOwnPrice != null ? 'success' : 'neutral'}
          size={bestOwnPrice != null ? 30 : 15}
        />
      </div>

      {selected && (
        <Card>
          <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '14px' }}>Posición dentro del rango</div>
          <RangePositionBar
            low={Number(selected.projection_low)}
            median={Number(selected.frai_value)}
            high={Number(selected.projection_high)}
            markers={ownOptions.map(o => ({ value: o.price, label: o.name, color: o.price === bestOwnPrice ? 'var(--success-text)' : 'var(--accent-primary)' }))}
          />
          {refs.length > 0 && (
            <div style={{ marginTop: '22px', paddingTop: '18px', borderTop: '1px solid var(--border-card)' }}>
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '4px' }}>Costos de referencia</div>
              <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '10px' }}>
                No cuentan como tu mejor costo ni entran a la mediana.
              </div>
              {refs.map((r, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: '16px', padding: '8px 0', borderTop: i ? '1px solid var(--border-card)' : 'none', fontSize: '12px' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{r.carrier || 'Carrier'}</div>
                    <div style={{ color: '#B36B00' }}>{refEtiqueta(r)}</div>
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontWeight: 700 }}>{moneyExact(Number(r.tarifa), selected?.currency)}</div>
                </div>
              ))}
            </div>
          )}
          {ownOptions.length > 0 && (
            <div style={{ marginTop: '22px', paddingTop: '18px', borderTop: '1px solid var(--border-card)' }}>
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '12px' }}>{ownEsReferencia ? 'Tus referencias (tarifas vencidas) vs mediana' : 'Tus opciones vs mediana'}</div>
              <OptionsVsMedianBars options={ownOptions} median={Number(selected.frai_value)} />
            </div>
          )}
        </Card>
      )}

      {selected && (
        <MercadoSerieChart
          origin={selected.origin_city}
          destination={selected.destination_city}
          equipment={selected.equipment_type}
          currency={selected.currency}
          tenantId={user?.tenantId}
        />
      )}

      <Phase2Frame title="Dónde se concentra el mercado" reason="backend nuevo">
        <div style={{ height: '120px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px', color: 'var(--text-secondary)' }}>
          Histograma de distribución — requiere guardar los datos individuales, no solo el resumen.
        </div>
      </Phase2Frame>

      <div style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-card)', overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
        <TRow header cols={['Ruta', 'Equipo', 'Mediana', 'Rango', 'Datos', 'Fuentes', 'Tendencia']} />
        {allRoutes.map((r, i) => (
          <TRow key={i} cols={[
            <span key="lane" style={{ fontWeight: 600, cursor: 'pointer' }} onClick={() => { setSelectedOrigin(r.origin_city); setSelectedDestination(r.destination_city); setSelectedEquipment(r.equipment_type); }}>
              {cityLabel(r.origin_city)} → {cityLabel(r.destination_city)}
            </span>,
            <span key="eq" style={{ color: 'var(--text-secondary)' }}>{equipLabel(r.equipment_type)}</span>,
            <span key="mkt" style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: 'var(--accent-primary)' }}>
              {money(r.frai_value, r.currency)}
            </span>,
            <span key="range" style={{ fontFamily: 'var(--mono)', fontSize: '12px', color: 'var(--text-secondary)' }}>
              {money(r.projection_low, r.currency)}–{money(r.projection_high, r.currency)}
            </span>,
            <span key="pts" style={{ fontFamily: 'var(--mono)', fontSize: '12px' }}>{r.sources?.point_count ?? '—'}</span>,
            <span key="src" style={{ fontFamily: 'var(--mono)', fontSize: '12px' }}>{r.sources?.tenant_count ?? '—'}</span>,
            <span key="trend" style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>— fase 2</span>,
          ]} />
        ))}
        </div>
      </div>

      <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
        Calculado con tarifas vigentes (tarifario y spot) de carriers, de toda la red de
        tenants de FRIA — nunca se muestra de qué empresa vino cada dato.
      </div>
    </div>
  );
}
