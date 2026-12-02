/* SM2291 Assignment 2 (Group 16) — Controlled Experiment Engine
   Implements the Section 1 2x2 within-subjects protocol:
     - IV1 technique: 'normal' (baseline single bar) vs 'two_bar' (dual-timeline)
     - IV2 shot_length: 'short' (<= 2s) vs 'long' (>= 7.4s formal / >= 6.4s practice)
     - Helper factor: picture_set 'X' vs 'Y' (12 formal scenes each), plus practice pools 'P1'/'P2' (4 each)
     - 8-order full counterbalancing (Orders 1..8 per Section 1 Table 5)
     - Shot-interval accuracy: correct iff user stops within [shot_start_sec, shot_end_sec]
     - 60-second timeout counted as incorrect (timed_out = 1, accuracy = 0)
     - Cancelled trials (blur/resize/pointer interrupt) logged and requeued to the end of the current block
     - Pass-through detection (H4): counts both jump-overs and scrub-throughs without stopping
     - Full 37-column CSV export (superset of Section 1 Appendix F + Assignment 2 brief requirements)
*/
(function (root, factory) {
  'use strict';
  var log = root && root.SM2291Log ? root.SM2291Log : require('./interaction-log.js');
  var defaultStimuli = root && root.SM2291Stimuli ? root.SM2291Stimuli : require('./assets/stimuli.js');
  var api = factory(root, log.toCSV, defaultStimuli);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SM2291Study = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root, toCSV, defaultStimuli) {
  'use strict';

  var COLUMNS = [
    'participant_id', 'order_no', 'technique', 'shot_length', 'picture_set',
    'block_no', 'trial_no', 'attempt_no', 'is_practice',
    'target_id', 'task_description', 'target_time_sec', 'shot_start_sec', 'shot_end_sec', 'shot_duration_sec', 'start_position_sec',
    'hint_start_sec', 'hint_end_sec',
    'trial_start_time', 'task_ready_time', 'trial_end_time', 'trial_duration_ms', 'task_elapsed_ms',
    'user_response', 'temporal_error_sec', 'accuracy', 'outcome', 'timed_out', 'cancelled', 'cancel_reason',
    'pass_through_count', 'fine_entries', 'mode_switches', 'drag_distance_px',
    'screen_width', 'screen_height', 'viewport_width', 'viewport_height', 'preview_pending'
  ];

  // Exact Section 1 Table 5 counterbalancing table (Orders 1..8)
  var ORDERS = {
    1: { orderNo: 1, firstTool: 'normal',  secondTool: 'two_bar', firstSet: 'X', secondSet: 'Y', shotOrder: ['short', 'long'] },
    2: { orderNo: 2, firstTool: 'normal',  secondTool: 'two_bar', firstSet: 'X', secondSet: 'Y', shotOrder: ['long', 'short'] },
    3: { orderNo: 3, firstTool: 'two_bar', secondTool: 'normal',  firstSet: 'X', secondSet: 'Y', shotOrder: ['short', 'long'] },
    4: { orderNo: 4, firstTool: 'two_bar', secondTool: 'normal',  firstSet: 'X', secondSet: 'Y', shotOrder: ['long', 'short'] },
    5: { orderNo: 5, firstTool: 'normal',  secondTool: 'two_bar', firstSet: 'Y', secondSet: 'X', shotOrder: ['short', 'long'] },
    6: { orderNo: 6, firstTool: 'normal',  secondTool: 'two_bar', firstSet: 'Y', secondSet: 'X', shotOrder: ['long', 'short'] },
    7: { orderNo: 7, firstTool: 'two_bar', secondTool: 'normal',  firstSet: 'Y', secondSet: 'X', shotOrder: ['short', 'long'] },
    8: { orderNo: 8, firstTool: 'two_bar', secondTool: 'normal',  firstSet: 'Y', secondSet: 'X', shotOrder: ['long', 'short'] }
  };

  var UNFINISHED = ['cue_loading', 'cue', 'start_loading', 'armed', 'active'];
  var MAX_RETRIES_PER_TARGET = 3;

  // Deterministic 32-bit hash + Mulberry32 PRNG for reproducible within-block shuffling
  function hashSeed(str) {
    var h = 2166136261 >>> 0;
    for (var i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(list, rng) {
    var arr = list.slice();
    for (var i = arr.length - 1; i > 0; i -= 1) {
      var j = Math.floor(rng() * (i + 1));
      var tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  // Maps P01..P08 (or any numeric suffix like P9 -> 1, PILOT2 -> 2) to Order 1..8
  function resolveOrder(participantId, explicitOrderNo) {
    if (explicitOrderNo != null && explicitOrderNo !== '') {
      var n = Number(explicitOrderNo);
      if (!Number.isInteger(n) || n < 1 || n > 8) {
        throw new RangeError('orderNo must be an integer between 1 and 8');
      }
      return Object.assign({}, ORDERS[n], { shotOrder: ORDERS[n].shotOrder.slice() });
    }
    var str = String(participantId || 'P01').trim();
    var m = str.match(/(\d+)\s*$/);
    var idx = m ? ((parseInt(m[1], 10) - 1) % 8 + 8) % 8 + 1 : ((hashSeed(str) % 8) + 1);
    return Object.assign({}, ORDERS[idx], { shotOrder: ORDERS[idx].shotOrder.slice() });
  }

  // Exact shot-interval distance: 0 inside [start, end], else distance to nearest cut edge
  function scoreShotInterval(selectedTimeSec, shotStartSec, shotEndSec) {
    if (!Number.isFinite(selectedTimeSec)) {
      return { accuracy: 0, temporalErrorSec: '' };
    }
    if (selectedTimeSec >= shotStartSec && selectedTimeSec <= shotEndSec) {
      return { accuracy: 1, temporalErrorSec: 0 };
    }
    var err = selectedTimeSec < shotStartSec
      ? shotStartSec - selectedTimeSec
      : selectedTimeSec - shotEndSec;
    return { accuracy: 0, temporalErrorSec: Math.round(err * 1000) / 1000 };
  }

  // Counts how many times a scrubbing trajectory passed over or through [shotStart, shotEnd] without stopping.
  // A pass-through is counted when:
  //   1) A single move jumps straight across the shot (below -> above or above -> below), OR
  //   2) The scrubber enters [shotStart, shotEnd] and leaves it before the final sample.
  function countPassThrough(samples, shotStartSec, shotEndSec) {
    if (!Array.isArray(samples) || samples.length < 2) return 0;
    function side(t) {
      if (t < shotStartSec) return -1;
      if (t > shotEndSec) return 1;
      return 0;
    }
    var count = 0;
    var prev = side(samples[0]);
    for (var i = 1; i < samples.length; i += 1) {
      var curr = side(samples[i]);
      if (prev === -1 && curr === 1) {
        count += 1; // jumped forward completely across shot
      } else if (prev === 1 && curr === -1) {
        count += 1; // jumped backward completely across shot
      } else if (prev === 0 && curr !== 0) {
        count += 1; // was inside shot, then left without stopping
      }
      prev = curr;
    }
    return count;
  }

  function elapsed(end, start) {
    return Math.round(Math.max(0, end - start) * 1000) / 1000;
  }

  function buildSessionSteps(config) {
    var stimuliItems = config.stimuli || (defaultStimuli && defaultStimuli.items) || [];
    if (!stimuliItems.length) throw new Error('Stimuli list is empty');
    var order = resolveOrder(config.participantId, config.orderNo);
    var trialsPerBlock = config.trialsPerBlock != null ? config.trialsPerBlock : 6;
    var practicePerHalf = config.practicePerHalf != null ? config.practicePerHalf : 4;
    if (trialsPerBlock < 1 || trialsPerBlock > 6) throw new RangeError('trialsPerBlock must be between 1 and 6');
    if (practicePerHalf < 0 || practicePerHalf > 4) throw new RangeError('practicePerHalf must be between 0 and 4');

    function pick(setCode, shotLength, isPractice, limit, salt) {
      var pool = stimuliItems.filter(function (item) {
        return item.set === setCode
          && (shotLength == null || item.shot_length === shotLength)
          && Boolean(item.is_practice) === Boolean(isPractice);
      });
      var rng = config.rng || mulberry32(hashSeed(config.participantId + '|' + order.orderNo + '|' + salt));
      // Stratified practice pick: when practicePerHalf == 2, guarantee 1 short + 1 long
      if (isPractice && shotLength == null && limit === 2) {
        var shorts = shuffle(pool.filter(function (x) { return x.shot_length === 'short'; }), rng);
        var longs = shuffle(pool.filter(function (x) { return x.shot_length === 'long'; }), rng);
        return shuffle([shorts[0], longs[0]].filter(Boolean), rng);
      }
      // Direction-balanced formal subset pick when limit < pool.length
      if (!isPractice && limit < pool.length) {
        var fwds = shuffle(pool.filter(function (x) { return x.search_dir === 'forward'; }), rng);
        var bwds = shuffle(pool.filter(function (x) { return x.search_dir === 'backward'; }), rng);
        var nFwd = Math.floor(limit / 2) + (limit % 2 === 1 && rng() < 0.5 ? 1 : 0);
        var nBwd = limit - nFwd;
        var chosen = fwds.slice(0, nFwd).concat(bwds.slice(0, nBwd));
        if (chosen.length < limit) {
          var rest = shuffle(pool.filter(function (x) { return !chosen.includes(x); }), rng);
          chosen = chosen.concat(rest.slice(0, limit - chosen.length));
        }
        return shuffle(chosen, rng);
      }
      return shuffle(pool, rng).slice(0, limit);
    }

    function toTrial(item, halfIndex, technique, blockNo, blockLabel, stepIndex) {
      return {
        kind: 'trial',
        halfIndex: halfIndex,
        technique: technique,
        uiCondition: technique === 'two_bar' ? 'dual' : 'baseline',
        shotLength: item.shot_length,
        pictureSet: item.set,
        blockNo: blockNo,
        blockLabel: blockLabel,
        isPractice: Boolean(item.is_practice),
        targetId: item.id,
        taskDescription: item.scene_en || item.id,
        sceneZh: item.scene_zh || '',
        cueImage: item.cue_image || '',
        targetTimeSec: item.target_time_sec,
        shotStartSec: item.shot_start_sec,
        shotEndSec: item.shot_end_sec,
        shotDurationSec: item.shot_duration_sec,
        startPositionSec: item.start_position_sec,
        hintStartSec: item.hint_start_sec != null ? item.hint_start_sec : '',
        hintEndSec: item.hint_end_sec != null ? item.hint_end_sec : '',
        attemptNo: 1,
        stepIndex: stepIndex
      };
    }

    // Build ordered steps: each half = instruction -> practice -> blockA -> short_rest -> blockB, with 2-min break between halves
    var steps = [];
    var halves = [
      { halfIndex: 1, technique: order.firstTool,  setCode: order.firstSet,  practiceSet: 'P1', blockNos: [1, 2] },
      { halfIndex: 2, technique: order.secondTool, setCode: order.secondSet, practiceSet: 'P2', blockNos: [3, 4] }
    ];

    halves.forEach(function (h, hi) {
      steps.push({
        kind: 'instruction',
        halfIndex: h.halfIndex,
        technique: h.technique,
        uiCondition: h.technique === 'two_bar' ? 'dual' : 'baseline',
        pictureSet: h.setCode
      });

      if (practicePerHalf > 0) {
        var pracItems = pick(h.practiceSet, null, true, practicePerHalf, 'practice-' + h.halfIndex);
        pracItems.forEach(function (item) {
          steps.push(toTrial(item, h.halfIndex, h.technique, 0, 'Practice (Half ' + h.halfIndex + ')', steps.length));
        });
      }

      order.shotOrder.forEach(function (sl, bi) {
        var bNo = h.blockNos[bi];
        var formalItems = pick(h.setCode, sl, false, trialsPerBlock, 'block-' + bNo + '-' + sl);
        formalItems.forEach(function (item) {
          steps.push(toTrial(item, h.halfIndex, h.technique, bNo, 'Block ' + bNo, steps.length));
        });
        if (bi === 0) {
          steps.push({
            kind: 'rest',
            halfIndex: h.halfIndex,
            minRestSec: config.blockRestSec != null ? config.blockRestSec : 10,
            nextBlockNo: h.blockNos[1]
          });
        }
      });

      if (hi === 0) {
        steps.push({
          kind: 'break',
          halfIndex: 1,
          breakSec: config.midBreakSec != null ? config.midBreakSec : 120,
          nextTechnique: halves[1].technique
        });
      }
    });

    return { order: order, steps: steps };
  }

  function create(options) {
    options = options || {};
    var now = options.now || function () { return root.performance.now(); };
    var isoNow = options.isoNow || function () { return new Date().toISOString(); };
    var config = null;
    var order = null;
    var steps = [];
    var stepPtr = -1;
    var trialCounter = 0;
    var phase = 'idle';
    var timing = null;
    var records = [];

    function currentStep() { return steps[stepPtr] || null; }
    function copy(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

    function stepPhase(from, to, field) {
      if (phase !== from) return false;
      timing[field] = now();
      timing[field + 'ISO'] = isoNow();
      phase = to;
      return true;
    }

    function beginSession(input) {
      if (phase !== 'idle' && phase !== 'finished') return false;
      input = input || {};
      var pid = String(input.participantId || 'P01').trim() || 'P01';
      var built = buildSessionSteps(Object.assign({}, input, { participantId: pid }));
      config = {
        participantId: pid,
        orderNo: built.order.orderNo,
        cueDurationMs: input.cueDurationMs != null ? input.cueDurationMs : 5000,
        timeoutMs: input.timeoutMs != null ? input.timeoutMs : 60000,
        screenWidth: input.screenWidth != null ? input.screenWidth : '',
        screenHeight: input.screenHeight != null ? input.screenHeight : '',
        viewportWidth: input.viewportWidth != null ? input.viewportWidth : '',
        viewportHeight: input.viewportHeight != null ? input.viewportHeight : ''
      };
      order = built.order;
      steps = built.steps;
      stepPtr = -1;
      trialCounter = 0;
      timing = null;
      phase = 'configured';
      return true;
    }

    function advance() {
      if (!['configured', 'instruction', 'rest', 'break', 'complete', 'aborted'].includes(phase)) {
        return null;
      }
      stepPtr += 1;
      if (stepPtr >= steps.length) {
        phase = 'finished';
        timing = null;
        return null;
      }
      var s = currentStep();
      if (s.kind === 'instruction') {
        phase = 'instruction';
        timing = null;
        return copy(s);
      }
      if (s.kind === 'rest') {
        phase = 'rest';
        timing = null;
        return copy(s);
      }
      if (s.kind === 'break') {
        phase = 'break';
        timing = null;
        return copy(s);
      }
      trialCounter += 1;
      s.trialNo = trialCounter;
      timing = { readyISO: '', startISO: '', ready: null, start: null, cueShown: null };
      phase = 'cue_loading';
      return copy(s);
    }

    function cueHidden() {
      if (phase !== 'cue' || now() - timing.cueShown < config.cueDurationMs) return false;
      phase = 'start_loading';
      return true;
    }

    // Requeue a cancelled trial to the end of its current block (Section 1 §3.5)
    function requeueCurrentTrial(trial) {
      if (trial.attemptNo >= MAX_RETRIES_PER_TARGET) return false;
      var insertAt = stepPtr + 1;
      while (insertAt < steps.length) {
        var s = steps[insertAt];
        if (s.kind !== 'trial' || s.blockNo !== trial.blockNo || s.halfIndex !== trial.halfIndex) break;
        insertAt += 1;
      }
      var clone = copy(trial);
      clone.attemptNo = trial.attemptNo + 1;
      delete clone.trialNo;
      steps.splice(insertAt, 0, clone);
      return true;
    }

    function record(details, mode, reason) {
      details = details || {};
      var end = now();
      var endISO = isoNow();
      var current = currentStep();
      if (!current || current.kind !== 'trial') return null;

      var isCancelled = mode === 'cancelled';
      var isTimeout = mode === 'timeout';
      var sel = details.selectedTimeSec;
      var scored = isCancelled
        ? { accuracy: '', temporalErrorSec: '' }
        : isTimeout
          ? { accuracy: 0, temporalErrorSec: Number.isFinite(sel) ? scoreShotInterval(sel, current.shotStartSec, current.shotEndSec).temporalErrorSec : '' }
          : scoreShotInterval(sel, current.shotStartSec, current.shotEndSec);

      var passThrough = details.passThroughCount != null
        ? details.passThroughCount
        : Array.isArray(details.scrubSamples)
          ? countPassThrough(details.scrubSamples, current.shotStartSec, current.shotEndSec)
          : 0;

      var isNormal = current.technique === 'normal';
      var row = {
        participant_id: config.participantId,
        order_no: config.orderNo,
        technique: current.technique,
        shot_length: current.shotLength,
        picture_set: current.pictureSet,
        block_no: current.blockNo,
        trial_no: current.trialNo,
        attempt_no: current.attemptNo,
        is_practice: current.isPractice ? 1 : 0,
        target_id: current.targetId,
        task_description: current.taskDescription,
        target_time_sec: current.targetTimeSec,
        shot_start_sec: current.shotStartSec,
        shot_end_sec: current.shotEndSec,
        shot_duration_sec: current.shotDurationSec,
        start_position_sec: current.startPositionSec,
        hint_start_sec: current.hintStartSec,
        hint_end_sec: current.hintEndSec,
        trial_start_time: timing.startISO || '',
        task_ready_time: timing.readyISO || '',
        trial_end_time: endISO,
        trial_duration_ms: timing.start == null ? '' : elapsed(end, timing.start),
        task_elapsed_ms: timing.ready == null ? '' : elapsed(end, timing.ready),
        user_response: isCancelled ? '' : (Number.isFinite(sel) ? Math.round(sel * 1000) / 1000 : ''),
        temporal_error_sec: scored.temporalErrorSec,
        accuracy: scored.accuracy,
        outcome: isCancelled ? 'cancelled' : isTimeout ? 'timeout' : scored.accuracy === 1 ? 'correct' : 'incorrect',
        timed_out: isTimeout ? 1 : 0,
        cancelled: isCancelled ? 1 : 0,
        cancel_reason: isCancelled ? (reason || 'cancel') : '',
        pass_through_count: passThrough,
        fine_entries: isNormal ? 0 : (details.fineEntryCount || 0),
        mode_switches: isNormal ? 0 : (details.modeSwitchCount || 0),
        drag_distance_px: details.dragDistancePx != null ? Math.round(details.dragDistancePx * 10) / 10 : 0,
        screen_width: details.screenWidth != null ? details.screenWidth : config.screenWidth,
        screen_height: details.screenHeight != null ? details.screenHeight : config.screenHeight,
        viewport_width: details.viewportWidth != null ? details.viewportWidth : config.viewportWidth,
        viewport_height: details.viewportHeight != null ? details.viewportHeight : config.viewportHeight,
        preview_pending: details.previewPending != null ? Boolean(details.previewPending) : false
      };

      records.push(row);
      if (isCancelled && reason !== 'exit') {
        requeueCurrentTrial(current);
        phase = 'aborted';
      } else if (isCancelled) {
        phase = 'aborted';
      } else {
        phase = 'complete';
      }
      return Object.assign({}, row);
    }

    function cancel(reason, details) {
      if (!UNFINISHED.includes(phase)) return null;
      return record(details || {}, 'cancelled', reason || 'cancel');
    }

    function timeout(details) {
      if (phase !== 'armed' && phase !== 'active') return null;
      return record(details || {}, 'timeout', 'timeout_60s');
    }

    function remainingTrials() {
      var rem = 0;
      for (var i = Math.max(0, stepPtr); i < steps.length; i += 1) {
        if (steps[i].kind === 'trial') rem += 1;
      }
      return rem;
    }

    function totalPlannedTrials() {
      var tot = 0;
      for (var i = 0; i < steps.length; i += 1) {
        if (steps[i].kind === 'trial') tot += 1;
      }
      return tot;
    }

    function completedTrialsCount() {
      var done = 0;
      for (var i = 0; i < stepPtr && i < steps.length; i += 1) {
        if (steps[i].kind === 'trial') done += 1;
      }
      if (phase === 'complete' || phase === 'aborted') done += 1;
      return done;
    }

    return {
      beginSession: beginSession,
      advance: advance,
      nextTrial: advance, // alias
      cueShown: function () { return stepPhase('cue_loading', 'cue', 'cueShown'); },
      cueHidden: cueHidden,
      arm: function () { return stepPhase('start_loading', 'armed', 'ready'); },
      start: function () { return stepPhase('armed', 'active', 'start'); },
      finish: function (details) { return phase === 'active' ? record(details || {}, 'release') : null; },
      timeout: timeout,
      cancel: cancel,
      exit: function (reason, details) {
        var row = cancel(reason || 'exit', details);
        config = null; order = null; steps = []; stepPtr = -1; timing = null; phase = 'idle';
        return row;
      },
      order: function () { return copy(order); },
      currentStep: function () { return copy(currentStep()); },
      // Safe participant-facing state: NEVER leaks target timestamps, shot edges, or start positions
      state: function () {
        var cur = currentStep();
        var isTrial = cur && cur.kind === 'trial';
        return {
          phase: phase,
          stepKind: cur ? cur.kind : null,
          participantId: config ? config.participantId : null,
          orderNo: order ? order.orderNo : null,
          halfIndex: cur ? cur.halfIndex : null,
          technique: isTrial || (cur && cur.kind === 'instruction') ? cur.technique : null,
          uiCondition: isTrial || (cur && cur.kind === 'instruction') ? cur.uiCondition : null,
          blockNo: isTrial ? cur.blockNo : null,
          blockLabel: isTrial ? cur.blockLabel : null,
          isPractice: isTrial ? cur.isPractice : false,
          trialNo: isTrial ? cur.trialNo : 0,
          completedSteps: completedTrialsCount(),
          totalTrials: totalPlannedTrials(),
          remainingTrials: remainingTrials(),
          hintStartSec: isTrial && (phase === 'armed' || phase === 'active') ? cur.hintStartSec : null,
          hintEndSec: isTrial && (phase === 'armed' || phase === 'active') ? cur.hintEndSec : null,
          cueRemainingMs: phase === 'cue' ? Math.max(0, Math.ceil(config.cueDurationMs - (now() - timing.cueShown))) : 0,
          timeoutRemainingMs: (phase === 'armed' || phase === 'active') && timing && timing.ready != null
            ? Math.max(0, Math.ceil(config.timeoutMs - (now() - timing.ready)))
            : (config ? config.timeoutMs : 60000)
        };
      },
      rows: function () { return records.map(function (r) { return Object.assign({}, r); }); },
      toCSV: function () { return toCSV(COLUMNS, records); },
      clearRows: function () { records = []; }
    };
  }

  return {
    COLUMNS: COLUMNS.slice(),
    ORDERS: ORDERS,
    resolveOrder: resolveOrder,
    scoreShotInterval: scoreShotInterval,
    countPassThrough: countPassThrough,
    buildSessionSteps: buildSessionSteps,
    create: create
  };
}));
