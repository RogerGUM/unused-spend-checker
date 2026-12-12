/* Unused Spend Checker: scoring engine.
   Every price, weight, question and feature lives in checker-data.json.
   This file only does the arithmetic, so the logic can be read and changed
   without touching code. Works in the browser (window.CheckerEngine) and in
   Node (module.exports) so the test profiles run against the same code.

   The money rule, in plain words:
   - Idle seats are priced at the cheapest seat type owned and taken out of the
     seat counts first, so a seat never counts twice and idle never tops the bill.
   - A Starter plan costs what the customer pays per Starter seat times the core
     seats in use. That cost is split across the Starter features of every Hub
     you have on Starter.
   - On the Customer Platform bundle every line is scaled by the bundle price over
     the separate Hub prices (factor in the data file).
   - A Pro or Enterprise tier costs more than the tier below it. That extra
     (the "premium" in the data file) is split across the features that tier
     adds, by weight. Per-seat Hubs multiply the premium by your seats.
   - A feature you don't use counts its share. Not sure counts nothing. */
(function (root) {
  var RANK = { free: 0, starter: 1, pro: 2, enterprise: 3 };

  function tierOf(answers, hubId) {
    return (answers.tiers || {})[hubId] || null;
  }

  function seatCount(answers, key) {
    var s = answers.seats && answers.seats[key];
    return s ? Math.max(1, Number(s)) : 1;
  }

  function shows(q, answers) {
    var s = q.show_if;
    if (!s) return true;
    if (s.hub_min) {
      var ok = Object.keys(s.hub_min).some(function (hub) {
        var t = tierOf(answers, hub);
        return t && RANK[t] >= RANK[s.hub_min[hub]];
      });
      if (!ok) return false;
    }
    if (s.hub_is) {
      var ok2 = Object.keys(s.hub_is).some(function (hub) { return tierOf(answers, hub) === s.hub_is[hub]; });
      if (!ok2) return false;
    }
    if (s.answer) {
      if (s.answer.in.indexOf(answers[s.answer.q]) < 0) return false;
    }
    return true;
  }

  function visibleQuestions(data, answers) {
    return data.questions.filter(function (q) { return shows(q, answers); });
  }

  function featureStatus(f, answers) {
    var a = answers[f.question];
    if (a == null) return 'unanswered';
    if (f.used.indexOf(a) >= 0) return 'used';
    if (f.unused.indexOf(a) >= 0) return 'unused';
    return 'unsure';
  }

  function starterPrice(data, answers) {
    var st = data.starter, a = st.price_question ? answers[st.price_question] : null;
    var v = a != null && st.price_values ? st.price_values[a] : null;
    return v != null ? v : st.seat_price;
  }

  // Customer Platform bundle: every line is figured at the bundle's discount off
  // the Hubs bought one by one. Seats beyond the bundle's own count at full price.
  function bundleFactor(data, answers) {
    if (!answers.bundle || !data.bundle) return null;
    var lv = answers.bundle_tier || Object.keys(answers.tiers || {}).map(function (h) { return answers.tiers[h]; })[0];
    var f = data.bundle.factor[lv];
    return f == null ? null : f;
  }

  // Monthly premium for one hub at one paid level, on seats in use only.
  function premium(data, hubId, level, answers, idleBy) {
    var t = data.hubs[hubId].tiers[level];
    if (!t) return 0;
    var f = bundleFactor(data, answers);
    if (t.premium_per_seat != null) {
      var active = Math.max(0, seatCount(answers, t.seat_key) - (idleBy[t.seat_key] || 0));
      if (f == null) return t.premium_per_seat * active;
      var inc = Math.min(active, (data.bundle.included_seats || {})[t.seat_key] || 0);
      return t.premium_per_seat * (inc * f + (active - inc));
    }
    return (t.premium_monthly || 0) * (f == null ? 1 : f);
  }

  function line(f, data, status, yearly, level) {
    return { id: f.id, ids: [f.id], name: f.name, question: f.question, hub: f.hub, hub_name: data.hubs[f.hub].name, hubs: [data.hubs[f.hub].short], tier: level,
      status: status, yearly: yearly, what: f.what, first_step: f.first_step, effort: f.effort };
  }

  // One answer can cover the same feature in two Hubs (dashboards, lead scoring,
  // custom objects). The bill keeps them per Hub; the result lists merge them.
  function merge(list) {
    var out = [], at = {};
    list.forEach(function (l) {
      var k = l.question + '|' + l.name + '|' + l.status;
      if (at[k] == null) { at[k] = out.length; out.push(Object.assign({}, l, { ids: l.ids.slice(), hubs: l.hubs.slice() })); return; }
      var m = out[at[k]];
      m.yearly += l.yearly; m.ids.push(l.id); if (m.hubs.indexOf(l.hubs[0]) < 0) m.hubs.push(l.hubs[0]);
      m.id = m.ids.join('+');
      m.hub_name = m.hubs.length === 2 ? m.hubs.join(' and ') + ' Hub' : m.hubs.slice(0, -1).join(', ') + ' and ' + m.hubs[m.hubs.length - 1] + ' Hub';
    });
    return out;
  }

  // Seat types the account owns, cheapest first. Starter seats share one pool.
  function seatTypes(data, answers, hubs, tiers) {
    var types = [], seen = {};
    var sp = starterPrice(data, answers);
    hubs.forEach(function (h) {
      var lvl = tiers[h], t = data.hubs[h].tiers[lvl];
      if (!t) return;
      if (lvl === 'starter') { if (!seen.core) { seen.core = 1; types.push({ key: 'core', price: sp, seats: seatCount(answers, 'core') }); } return; }
      if (t.seat_key && t.seat_price) { if (!seen[t.seat_key]) { seen[t.seat_key] = 1; types.push({ key: t.seat_key, price: t.seat_price, seats: seatCount(answers, t.seat_key) }); } return; }
    });
    // Pro or Enterprise Marketing, Content or Data Hub include Core seats in a base fee.
    // Next to per-seat Hubs, an idle person may hold one of those, so price at the Core seat rate.
    var base = hubs.filter(function (h) { var t = data.hubs[h].tiers[tiers[h]]; return RANK[tiers[h]] >= 2 && t && t.premium_monthly != null; });
    if (base.length && types.length && data.core_seat) {
      var top = base.some(function (h) { return tiers[h] === 'enterprise'; }) ? 'enterprise' : 'pro';
      var inc = base.reduce(function (s, h) { return s + (data.hubs[h].tiers[tiers[h]].included_seats || 0); }, 0);
      types.push({ key: 'core_base', price: data.core_seat[top], seats: inc });
    }
    return types.sort(function (a, b) { return a.price - b.price; });
  }

  function score(data, answers) {
    var tiers = answers.tiers || {};
    var lines = [];
    var hubs = Object.keys(tiers).filter(function (h) { return data.hubs[h] && RANK[tiers[h]] >= 1; });

    // 0. Paid seats nobody uses: priced at the cheapest seat type owned, and taken
    //    out of the seat counts below so the same seat never counts twice.
    var extras = [], idleBy = {};
    var sd = data.seats, sa = answers[sd.question];
    if (sa != null) {
      var types = seatTypes(data, answers, hubs, tiers);
      var idleN = sd.values[sa];
      if (sa === 'unsure') {
        extras.push({ id: 'idle_seats', name: 'Paid seats nobody may be using', status: 'unsure', yearly: 0, hub_name: 'Seats', what: sd.what, first_step: sd.first_step, effort: sd.effort });
      } else if (idleN > 0 && types.length) {
        var left = idleN, cost = 0, n = 0;
        types.forEach(function (t) {
          if (left <= 0) return;
          var take = Math.min(left, t.seats);
          idleBy[t.key] = (idleBy[t.key] || 0) + take; cost += take * t.price; n += take; left -= take;
        });
        extras.push({ id: 'idle_seats', name: n + (n === 1 ? ' paid seat nobody uses' : ' paid seats nobody uses'), status: 'unused',
          yearly: Math.round(cost * 12), hub_name: 'Seats', what: sd.what, first_step: sd.first_step, effort: sd.effort, count: n, seat_price: types[0].price });
      } else if (idleN > 0) {
        extras.push({ id: 'idle_seats', name: 'Seats nobody uses', status: 'unsure', yearly: 0, hub_name: 'Seats', what: sd.what_base, first_step: sd.first_step, effort: sd.effort });
      }
    }

    // 1. Starter pool: one seat cost shared by every Starter Hub, seats in use only
    var starterHubs = hubs.filter(function (h) { return tiers[h] === 'starter'; });
    if (starterHubs.length) {
      var poolMonthly = starterPrice(data, answers) * Math.max(0, seatCount(answers, 'core') - (idleBy.core || 0));
      var pool = data.features.filter(function (f) { return f.tier === 'starter' && starterHubs.indexOf(f.hub) >= 0; });
      var pw = pool.reduce(function (s, f) { return s + f.weight; }, 0) || 1;
      pool.forEach(function (f) {
        lines.push(line(f, data, featureStatus(f, answers), Math.round(poolMonthly * f.weight / pw * 12), 'starter'));
      });
    }

    // 2. Pro and Enterprise premiums, hub by hub
    hubs.forEach(function (h) {
      ['pro', 'enterprise'].forEach(function (level) {
        if (RANK[level] > RANK[tiers[h]]) return;
        var p = premium(data, h, level, answers, idleBy);
        var feats = data.features.filter(function (f) { return f.hub === h && f.tier === level; });
        var w = feats.reduce(function (s, f) { return s + f.weight; }, 0) || 1;
        feats.forEach(function (f) {
          lines.push(line(f, data, featureStatus(f, answers), Math.round(p * f.weight / w * 12), level));
        });
      });
    });

    // 3. Marketing contacts billed above the plan but never emailed
    var mc = data.marketing_contacts, mt = tiers.marketing;
    if (mc && RANK[mt] >= 1) {
      var over = answers[mc.over_question], band = answers[mc.stale_question], rule = mc.tiers[mt];
      if (over === 'yes' && band != null && band !== 'unsure') {
        var stale = mc.bands[band], blocks = Math.floor(stale / rule.block_size);
        if (blocks > 0) extras.push({ id: 'stale_contacts', name: 'Marketing contacts you pay for but never email', status: 'unused',
          yearly: Math.round(blocks * rule.block_price * 12), hub_name: 'Marketing contacts', what: mc.what, first_step: mc.first_step, effort: mc.effort, blocks: blocks });
        else if (stale > 0) extras.push({ id: 'stale_contacts', name: 'Some marketing contacts you pay for may not get email', status: 'unsure', yearly: 0,
          hub_name: 'Marketing contacts', what: mc.what, first_step: mc.first_step, effort: mc.effort });
      } else if (over === 'unsure' || (over === 'yes' && band === 'unsure')) {
        extras.push({ id: 'stale_contacts', name: 'Marketing contacts you may pay for but never email', status: 'unsure', yearly: 0,
          hub_name: 'Marketing contacts', what: mc.what, first_step: mc.first_step, effort: mc.effort });
      }
    }

    // Features drive the score and the "switch on" list. Seats and contacts are
    // things to trim at renewal, so they're listed on their own and left out of the score.
    var merged = merge(lines);
    var byDollars = function (a, b) { return b.yearly - a.yearly; };
    var idle = merged.filter(function (l) { return l.status === 'unused'; }).sort(byDollars);
    var used = merged.filter(function (l) { return l.status === 'used'; }).sort(byDollars);
    var trims = extras.filter(function (l) { return l.status === 'unused'; }).sort(byDollars);
    var unsure = merged.filter(function (l) { return l.status === 'unsure'; }).concat(extras.filter(function (l) { return l.status === 'unsure'; }));
    var sum = function (a) { return a.reduce(function (s, l) { return s + l.yearly; }, 0); };
    var idleTotal = sum(idle), usedTotal = sum(used), trimTotal = sum(trims);
    var judged = usedTotal + idleTotal;
    var sc = judged > 0 ? Math.round(100 * usedTotal / judged) : null;
    var band2 = sc == null ? null : data.score_bands.filter(function (b) { return sc >= b.min; })[0];

    return { score: sc, band: band2, idle_total: idleTotal, used_total: usedTotal, trim_total: trimTotal,
      idle: idle, used: used, trims: trims, unsure: unsure, lines: lines, extras: extras, idle_seats_by_type: idleBy };
  }

  var api = { score: score, visibleQuestions: visibleQuestions, starterPrice: starterPrice, bundleFactor: bundleFactor, RANK: RANK };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.CheckerEngine = api;
})(this);
