// Modelo: Poisson con fuerza de ataque/defensa, ventaja de campo,
// peso por antigüedad y corrección Dixon-Coles para marcadores bajos.
(function (root) {
  const CFG = {
    halfLife: 180,     // días: un partido de hace 180 días pesa la mitad
    prior: 5,          // "partidos fantasma" que frenan conclusiones con poca muestra
    sotMix: 0.3,       // peso de los tiros a puerta frente a los goles reales
    rho: -0.08,        // corrección Dixon-Coles (valor fijo)
    // Ajuste por baja: son supuestos razonables, NO están calibrados con datos
    injury: { clave: 0.08, titular: 0.04, rotacion: 0.015 },
    injuryCap: 0.25,
  };

  function splitLine(line) {
    const out = []; let cur = '', q = false;
    for (const c of line) {
      if (c === '"') q = !q;
      else if (c === ',' && !q) { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur); return out;
  }

  function parseCSV(text) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return [];
    const head = splitLine(lines[0]).map(h => h.trim());
    const num = v => (v === undefined || v.trim() === '' || isNaN(+v)) ? null : +v;
    return lines.slice(1).map(line => {
      const c = splitLine(line), r = {};
      head.forEach((h, i) => r[h] = c[i]);
      const [d, m, y] = (r.Date || '').split('/').map(Number);
      return {
        date: new Date(Date.UTC(y < 100 ? 2000 + y : y, m - 1, d)),
        home: (r.HomeTeam || '').trim(), away: (r.AwayTeam || '').trim(),
        hg: num(r.FTHG), ag: num(r.FTAG),
        hs: num(r.HS), as: num(r.AS), hst: num(r.HST), ast: num(r.AST),
        hc: num(r.HC), ac: num(r.AC), hy: num(r.HY), ay: num(r.AY),
      };
    }).filter(m => m.home && m.away && m.hg !== null && m.ag !== null && !isNaN(m.date));
  }

  function fit(matches, refDate) {
    const teams = [...new Set(matches.flatMap(m => [m.home, m.away]))].sort();
    let g = 0, sot = 0, gs = 0;
    for (const m of matches) if (m.hst !== null && m.ast !== null) {
      sot += m.hst + m.ast; gs += m.hg + m.ag;
    }
    const conv = sot ? gs / sot : 0;
    const blend = (goals, t) => (t === null || !conv) ? goals : (1 - CFG.sotMix) * goals + CFG.sotMix * t * conv;
    const rows = matches.map(m => ({
      h: m.home, a: m.away,
      w: Math.pow(0.5, Math.max(0, (refDate - m.date) / 864e5) / CFG.halfLife),
      x: blend(m.hg, m.hst), y: blend(m.ag, m.ast),
    }));
    let W = 0, H = 0, A = 0;
    for (const r of rows) { W += r.w; H += r.w * r.x; A += r.w * r.y; }
    const muH = H / W, muA = A / W;
    g = (muH + muA) / 2;
    const att = {}, def = {};
    teams.forEach(t => { att[t] = 1; def[t] = 1; });
    for (let it = 0; it < 60; it++) {
      for (const [target, other, isAtt] of [[att, def, true], [def, att, false]]) {
        const obs = {}, exp = {};
        teams.forEach(t => { obs[t] = CFG.prior * g; exp[t] = CFG.prior * g; });
        for (const r of rows) {
          // ataque: lo que marca; defensa: lo que encaja (más alto = peor)
          const hk = isAtt ? r.h : r.a, ak = isAtt ? r.a : r.h;
          const ho = isAtt ? r.a : r.h, ao = isAtt ? r.h : r.a;
          obs[hk] += r.w * r.x; exp[hk] += r.w * muH * other[ho];
          obs[ak] += r.w * r.y; exp[ak] += r.w * muA * other[ao];
        }
        teams.forEach(t => target[t] = obs[t] / exp[t]);
        const mean = teams.reduce((s, t) => s + target[t], 0) / teams.length;
        teams.forEach(t => target[t] /= mean);
      }
    }
    return { teams, att, def, muH, muA };
  }

  // bajas: [{role:'ataque'|'defensa', level:'clave'|'titular'|'rotacion'}]
  function injuryFactors(list = []) {
    let a = 0, d = 0;
    for (const i of list) {
      const v = CFG.injury[i.level] || 0;
      if (i.role === 'ataque') a += v; else d += v;
    }
    return { attack: 1 - Math.min(a, CFG.injuryCap), concede: 1 + Math.min(d, CFG.injuryCap) };
  }

  function poisson(k, l) {
    let p = Math.exp(-l);
    for (let i = 1; i <= k; i++) p *= l / i;
    return p;
  }

  function predict(model, home, away, injHome, injAway) {
    const ih = injuryFactors(injHome), ia = injuryFactors(injAway);
    const lh = model.muH * model.att[home] * model.def[away] * ih.attack * ia.concede;
    const la = model.muA * model.att[away] * model.def[home] * ia.attack * ih.concede;
    const cells = []; let total = 0;
    for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
      let tau = 1;
      if (i === 0 && j === 0) tau = 1 - lh * la * CFG.rho;
      else if (i === 0 && j === 1) tau = 1 + lh * CFG.rho;
      else if (i === 1 && j === 0) tau = 1 + la * CFG.rho;
      else if (i === 1 && j === 1) tau = 1 - CFG.rho;
      const p = Math.max(0, tau) * poisson(i, lh) * poisson(j, la);
      cells.push({ i, j, p }); total += p;
    }
    const r = { lh, la, win: 0, draw: 0, loss: 0, over25: 0, btts: 0 };
    for (const c of cells) {
      c.p /= total;
      if (c.i > c.j) r.win += c.p; else if (c.i === c.j) r.draw += c.p; else r.loss += c.p;
      if (c.i + c.j > 2) r.over25 += c.p;
      if (c.i && c.j) r.btts += c.p;
    }
    r.scores = cells.sort((a, b) => b.p - a.p).slice(0, 5);
    return r;
  }

  // Medias de un equipo en la temporada dada, en casa o fuera
  function teamStats(matches, team, atHome) {
    const list = matches.filter(m => (atHome ? m.home : m.away) === team);
    const avg = (h, a) => {
      const v = list.map(m => m[atHome ? h : a]).filter(x => x !== null);
      return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
    };
    return {
      n: list.length,
      gf: avg('hg', 'ag'), gc: avg('ag', 'hg'), shots: avg('hs', 'as'),
      sot: avg('hst', 'ast'), corners: avg('hc', 'ac'), yellows: avg('hy', 'ay'),
    };
  }

  function form(matches, team, n = 5) {
    return matches.filter(m => m.home === team || m.away === team)
      .sort((a, b) => b.date - a.date).slice(0, n).map(m => {
        const home = m.home === team;
        const f = home ? m.hg : m.ag, c = home ? m.ag : m.hg;
        return { ...m, res: f > c ? 'G' : f === c ? 'E' : 'P' };
      });
  }

  // Prueba hacia atrás: cada partido se predice solo con partidos anteriores
  function backtest(all, from) {
    const sorted = [...all].sort((a, b) => a.date - b.date);
    const cache = new Map();
    let n = 0, hit = 0, brier = 0, base = 0, homeHit = 0;
    for (const m of sorted) {
      if (m.date < from) continue;
      const key = +m.date;
      if (!cache.has(key)) {
        const past = sorted.filter(p => p.date < m.date);
        cache.set(key, past.length >= 100 ? { model: fit(past, m.date), past } : null);
      }
      const c = cache.get(key);
      if (!c || !c.model.teams.includes(m.home) || !c.model.teams.includes(m.away)) continue;
      const p = predict(c.model, m.home, m.away);
      const probs = [p.win, p.draw, p.loss];
      const real = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
      const freq = [0, 0, 0];
      c.past.forEach(q => freq[q.hg > q.ag ? 0 : q.hg === q.ag ? 1 : 2]++);
      probs.forEach((v, k) => {
        brier += (v - (k === real)) ** 2;
        base += (freq[k] / c.past.length - (k === real)) ** 2;
      });
      if (probs.indexOf(Math.max(...probs)) === real) hit++;
      if (real === 0) homeHit++;
      n++;
    }
    return n ? { n, accuracy: hit / n, homeAccuracy: homeHit / n, brier: brier / n, baseBrier: base / n } : null;
  }

  const api = { CFG, parseCSV, fit, predict, injuryFactors, teamStats, form, backtest };
  if (typeof module !== 'undefined') module.exports = api; else root.Model = api;
})(this);
