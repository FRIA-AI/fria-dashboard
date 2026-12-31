import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../supabaseClient';
import { fmtMarket } from '../lib/frai';

const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const W = 760, H = 270, PL = 64, PR = 16, PT = 14, PB = 30;
const COLOR_A = 'var(--accent-primary)';
const COLOR_B = '#9AA0A6';
const COLOR_O = 'var(--success-text, #1E8E5A)';

function money(v, cur) {
  return `$${fmtMarket(v)}${cur && cur !== 'MXN' ? ' ' + cur : ''}`;
}

// Parte una serie de 12 posiciones (null = sin dato) en tramos consecutivos
function tramos(arr) {
  const out = [];
  let cur = [];
  arr.forEach((v, i) => {
    if (v) cur.push({ i, v });
    else if (cur.length) { out.push(cur); cur = []; }
  });
  if (cur.length) out.push(cur);
  return out;
}

export default function MercadoSerieChart({ origin, destination, equipment, currency, tenantId }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [anio, setAnio] = useState(new Date().getFullYear());
  const [hover, setHover] = useState(null);
  const [propias, setPropias] = useState([]);

  useEffect(() => {
    let vivo = true;
    async function load() {
      if (!origin || !destination || !equipment) { setRows([]); setLoading(false); return; }
      setLoading(true);
      const { data, error } = await supabase.rpc('mercado_serie', {
        p_origin: origin, p_destination: destination, p_equipment: equipment,
      });
      if (!vivo) return;
      if (error) { console.error('[FRIA] Error en mercado_serie:', error); setRows([]); }
      else setRows(data || []);
      setLoading(false);
    }
    load();
    return () => { vivo = false; };
  }, [origin, destination, equipment]);

  // Tu mejor costo por mes: misma funcion que usa Historial (tarifas_serie_ruta), solo tus carriers
  useEffect(() => {
    let vivo = true;
    async function loadPropias() {
      if (!tenantId || !origin || !destination || !equipment) { setPropias([]); return; }
      const hoy = new Date();
      const fin = anio >= hoy.getFullYear() ? hoy : new Date(anio, 11, 31);
      const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const { data, error } = await supabase.rpc('tarifas_serie_ruta', {
        p_tenant: tenantId, p_origin: origin, p_destination: destination, p_equipment: equipment,
        p_periodo: 'mes', p_desde: `${anio}-01-01`, p_hasta: iso(fin),
      });
      if (!vivo) return;
      if (error) { console.error('[FRIA] Error en tarifas_serie_ruta (MI):', error); setPropias([]); return; }
      setPropias(data || []);
    }
    loadPropias();
    return () => { vivo = false; };
  }, [tenantId, origin, destination, equipment, anio]);

  const porAnio = useMemo(() => {
    const m = {};
    rows.forEach(r => {
      const y = Number(String(r.mes).slice(0, 4));
      const mi = Number(String(r.mes).slice(5, 7)) - 1;
      (m[y] = m[y] || Array(12).fill(null))[mi] = {
        min: Number(r.minimo), med: Number(r.mediana), max: Number(r.maximo),
        puntos: r.puntos, tenants: r.tenants, moneda: r.moneda,
      };
    });
    return m;
  }, [rows]);

  const anios = useMemo(() => {
    const ys = new Set(Object.keys(porAnio).map(Number));
    ys.add(new Date().getFullYear());
    return [...ys].sort((a, b) => b - a);
  }, [porAnio]);

  const A = porAnio[anio] || Array(12).fill(null);
  const curMoneda = (rows[0] && rows[0].moneda) || currency || 'MXN';
  const O = useMemo(() => {
    const arr = Array(12).fill(null);
    (propias || []).filter(r => r.tipo === 'todos' && (r.moneda || 'MXN') === curMoneda).forEach(r => {
      if (Number(String(r.periodo).slice(0, 4)) !== anio) return;
      arr[Number(String(r.periodo).slice(5, 7)) - 1] = { med: Number(r.minimo), carriers: r.carriers };
    });
    return arr;
  }, [propias, curMoneda, anio]);
  const hayO = O.some(Boolean);
  const B = porAnio[anio - 1] || Array(12).fill(null);
  const hayA = A.some(Boolean), hayB = B.some(Boolean);
  const cur = (rows[0] && rows[0].moneda) || currency || 'MXN';

  // Escalas
  const vals = [];
  // Solo lo que se dibuja: banda y mediana del año elegido; del año anterior solo la mediana
  A.forEach(p => { if (p) vals.push(p.min, p.max, p.med); });
  B.forEach(p => { if (p) vals.push(p.med); });
  O.forEach(p => { if (p) vals.push(p.med); });
  let lo = vals.length ? Math.min(...vals) : 0;
  let hi = vals.length ? Math.max(...vals) : 1;
  if (hi === lo) { hi = lo * 1.1 + 1; lo = lo * 0.9; }
  const pad = (hi - lo) * 0.08;
  lo = Math.max(0, lo - pad); hi = hi + pad;
  const x = i => PL + (i + 0.5) * ((W - PL - PR) / 12);
  const y = v => PT + (1 - (v - lo) / (hi - lo)) * (H - PT - PB);
  const ticks = [0, 1, 2, 3].map(k => lo + ((hi - lo) * k) / 3);

  const linea = seg => seg.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.v.med).toFixed(1)}`).join(' ');
  const area = seg => `${linea(seg)} L${x(seg[seg.length - 1].i).toFixed(1)},${y(lo)} L${x(seg[0].i).toFixed(1)},${y(lo)} Z`;
  const banda = seg => {
    const arriba = seg.map(p => `${x(p.i).toFixed(1)},${y(p.v.max).toFixed(1)}`);
    const abajo = [...seg].reverse().map(p => `${x(p.i).toFixed(1)},${y(p.v.min).toFixed(1)}`);
    return `M${arriba.join(' L')} L${abajo.join(' L')} Z`;
  };

  const faltantes = s => s.map((p, i) => (p ? null : MESES[i])).filter(Boolean);
  const hoy = new Date();
  // No marcar como faltantes los meses futuros del año en curso
  const sinA = A.map((p, i) => (!p && !(anio === hoy.getFullYear() && i > hoy.getMonth()) ? MESES[i] : null)).filter(Boolean);
  const sinB = faltantes(B);

  const hp = hover != null ? { a: A[hover], b: B[hover], o: O[hover] } : null;
  const delta = hp && hp.a && hp.b ? ((hp.a.med / hp.b.med) - 1) * 100 : null;
  const deltaO = hp && hp.o && hp.a ? ((hp.o.med / hp.a.med) - 1) * 100 : null;

  const cardStyle = {
    background: 'var(--bg-card)', border: '1px solid var(--border-card)',
    borderRadius: 'var(--radius-lg)', padding: 'var(--card-padding)',
  };

  return (
    <div style={cardStyle}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
        <div>
          <div style={{ fontSize: '13px', fontWeight: 700 }}>Mediana de mercado · {anio} vs {anio - 1}</div>
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '2px' }}>
            Mediana mensual de tarifas de carriers ({cur}). La banda es el rango mín–máx de {anio}. Mínimo 3 datos por mes.
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', fontSize: '12px' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={COLOR_A} strokeWidth="2.5" /></svg>{anio}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={COLOR_B} strokeWidth="2" strokeDasharray="4 3" /></svg>{anio - 1}
          </span>
          {hayO && (
            <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={COLOR_O} strokeWidth="2" /></svg>Tu mejor costo
            </span>
          )}
          <select value={anio} onChange={e => setAnio(Number(e.target.value))} style={{
            height: '30px', borderRadius: 'var(--radius-md)', background: 'var(--bg-card)',
            border: '1px solid var(--border-input)', padding: '0 8px', fontSize: '12px',
            color: 'var(--text-primary)', fontFamily: 'var(--font)',
          }}>
            {anios.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
      </div>

      {loading ? (
        <div style={{ height: '120px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px', color: 'var(--text-secondary)' }}>Cargando…</div>
      ) : !hayA && !hayB && !hayO ? (
        <div style={{ padding: '28px 12px', textAlign: 'center', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          Esta ruta todavía no tiene historial suficiente en {anio} ni en {anio - 1}. El mercado de un mes se
          publica cuando hay al menos 3 tarifas de carriers que cubran ese mes. La gráfica se llena sola
          conforme se cargan tarifarios (incluidos los de años anteriores).
        </div>
      ) : (
        <>
          <div style={{ minHeight: '34px', fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '4px' }}>
            {hover == null ? 'Pasa el cursor sobre un mes para ver el detalle.' : (
              <span>
                <strong style={{ color: 'var(--text-primary)' }}>{MESES[hover]}</strong>
                {' · '}{anio}: {hp.a
                  ? <>mediana <strong style={{ color: 'var(--text-primary)' }}>{money(hp.a.med, cur)}</strong> (mín {money(hp.a.min, cur)} – máx {money(hp.a.max, cur)}, {hp.a.puntos} datos)</>
                  : 'sin datos suficientes'}
                {' · '}{anio - 1}: {hp.b
                  ? <>mediana <strong style={{ color: 'var(--text-primary)' }}>{money(hp.b.med, cur)}</strong> ({hp.b.puntos} datos)</>
                  : 'sin datos suficientes'}
                {delta != null && <> · <strong style={{ color: 'var(--text-primary)' }}>{delta >= 0 ? '+' : '−'}{Math.abs(delta).toFixed(1)}%</strong> vs {anio - 1}</>}
                {hp.o && <> · tu mejor costo <strong style={{ color: 'var(--text-primary)' }}>{money(hp.o.med, cur)}</strong>{deltaO != null && <> ({deltaO >= 0 ? '+' : '−'}{Math.abs(deltaO).toFixed(1)}% vs mediana)</>}</>}
              </span>
            )}
          </div>
          <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', display: 'block' }} onMouseLeave={() => setHover(null)}>
            {ticks.map((t, k) => (
              <g key={k}>
                <line x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} stroke="var(--border-card)" strokeWidth="1" />
                <text x={PL - 8} y={y(t) + 4} textAnchor="end" fontSize="10" fill="var(--text-secondary)">{money(t, '')}</text>
              </g>
            ))}
            {MESES.map((m, i) => (
              <text key={m} x={x(i)} y={H - 10} textAnchor="middle" fontSize="10" fill="var(--text-secondary)">{m}</text>
            ))}
            {tramos(A).map((seg, k) => seg.length > 1 && (
              <g key={'a' + k}>
                <path d={banda(seg)} fill={COLOR_A} opacity="0.10" />
                <path d={area(seg)} fill={COLOR_A} opacity="0.08" />
              </g>
            ))}
            {tramos(B).map((seg, k) => (
              <g key={'b' + k}>
                {seg.length > 1 && <path d={linea(seg)} fill="none" stroke={COLOR_B} strokeWidth="2" strokeDasharray="5 4" />}
                {seg.map(p => <circle key={p.i} cx={x(p.i)} cy={y(p.v.med)} r="2.5" fill={COLOR_B} />)}
              </g>
            ))}
            {tramos(A).map((seg, k) => (
              <g key={'l' + k}>
                {seg.length > 1 && <path d={linea(seg)} fill="none" stroke={COLOR_A} strokeWidth="2.5" strokeLinejoin="round" />}
                {seg.map(p => <circle key={p.i} cx={x(p.i)} cy={y(p.v.med)} r="3.5" fill={COLOR_A} />)}
              </g>
            ))}
            {tramos(O).map((seg, k) => (
              <g key={'o' + k}>
                {seg.length > 1 && <path d={linea(seg)} fill="none" stroke={COLOR_O} strokeWidth="2" strokeLinejoin="round" />}
                {seg.map(p => <circle key={p.i} cx={x(p.i)} cy={y(p.v.med)} r="3" fill={COLOR_O} />)}
              </g>
            ))}
            {hover != null && <line x1={x(hover)} x2={x(hover)} y1={PT} y2={H - PB} stroke="var(--text-secondary)" strokeWidth="1" strokeDasharray="2 3" opacity="0.5" />}
            {MESES.map((_, i) => (
              <rect key={i} x={x(i) - (W - PL - PR) / 24} y={PT} width={(W - PL - PR) / 12} height={H - PT - PB}
                fill="transparent" onMouseEnter={() => setHover(i)} onMouseMove={() => setHover(i)} />
            ))}
          </svg>
          <div style={{ marginTop: '8px', fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            {sinA.length > 0 && <div>{anio}: sin datos suficientes en {sinA.join(', ')}.</div>}
            {sinB.length > 0 && <div>{anio - 1}: sin datos suficientes en {sinB.join(', ')}.</div>}
            <div>El mes en curso se calcula al día de hoy y la serie se actualiza automáticamente.</div>
          </div>
        </>
      )}
    </div>
  );
}
