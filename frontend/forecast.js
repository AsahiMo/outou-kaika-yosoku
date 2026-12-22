// forecast.js — 「予報＋過去10年」で開花を予測するページ
//
// 気温の組み立て(9/1〜5/31相当の273日・6552時間):
//   1. アメダスの実測値がある時間 → 実測値
//   2. 実測の最終時刻より後〜約10日先まで → Open-Meteo(気象庁数値予報モデル)の予報値
//      (任意で、直近7日の「アメダス − 予報」の平均差を補正)
//   3. それ以降 → 過去10年それぞれの同じ時刻の実測気温(欠測は平年値で補う)
//   3.は10年ぶん別々に計算し、開花始・満開の中央値と最早〜最遅を求める。
//   1時間ごとのチルユニット・DTS積算は通常ページと同じ(shared.js accumulate)。

import { todayYmdJst, addDaysYmd } from "./season-calendar.mjs";
import {
  SEASON_DAYS,
  TOTAL_HOURS,
  el,
  loadTargetStations,
  loadCultivarParams,
  loadClimatology,
  loadHistory,
  fetchActualTemperature,
  actualToIndexMap,
  climatologyToArray,
  accumulate,
  indexToDate,
  formatDate,
  renderDateCell,
  CULTIVAR_COLORS,
  populateStationSelect,
  defaultCalcYear,
} from "./shared.js";

const FORECAST_DAYS = 10; // 今日から何日先までを予報値として使うか
const BIAS_DAYS = 7; // 補正量を求める直近の日数
const HOUR_MS = 3600 * 1000;

// ---------------------------------------------------------------------------
// Open-Meteo
// ---------------------------------------------------------------------------

/**
 * 地点の毎時気温を、直近 pastDays 日前から約11日先まで取得する。
 * 返り値: Map<時間index, 気温>。時刻はJST。Open-Meteoの "THH:00" は
 * その時刻ちょうどの気温で、アメダスの「時=h」(h時の観測)と同じ向きなので
 * idx = (時刻 - 9/1 0:00) / 1時間 - 1 に対応する。
 */
async function fetchForecastTemperature(station, seasonStartYear, pastDays) {
  const params = new URLSearchParams({
    latitude: String(station.lat),
    longitude: String(station.lon),
    elevation: String(station.alt),
    hourly: "temperature_2m",
    models: "jma_seamless",
    past_days: String(pastDays),
    forecast_days: String(FORECAST_DAYS + 1),
    timezone: "Asia/Tokyo",
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
  if (!res.ok) throw new Error(`予報データの取得に失敗しました (${res.status})`);
  const data = await res.json();
  const times = data.hourly?.time;
  const temps = data.hourly?.temperature_2m;
  if (!times || !temps) throw new Error("予報データの形式が想定と異なります");

  const seasonStartMs = Date.UTC(seasonStartYear, 8, 1);
  const map = new Map();
  for (let i = 0; i < times.length; i++) {
    if (temps[i] === null || temps[i] === undefined) continue;
    const [datePart, timePart] = times[i].split("T");
    const [y, m, d] = datePart.split("-").map(Number);
    const hh = Number(timePart.slice(0, 2));
    const ms = Date.UTC(y, m - 1, d, hh);
    map.set(Math.round((ms - seasonStartMs) / HOUR_MS) - 1, temps[i]);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 予測
// ---------------------------------------------------------------------------

function medianOf(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sortedValues[mid] : Math.round((sortedValues[mid - 1] + sortedValues[mid]) / 2);
}

function summarize(values) {
  const v = values.filter((x) => x !== null).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, min: null, median: null, max: null };
  return { n: v.length, min: v[0], median: medianOf(v), max: v[v.length - 1] };
}

async function predict(stid, { biasCorrect }) {
  const calcYear = defaultCalcYear();
  const seasonStartYear = calcYear - 1;
  const fromYmd = `${seasonStartYear}0901`;
  const day273Ymd = addDaysYmd(fromYmd, SEASON_DAYS - 1);
  const todayYmd = todayYmdJst();
  if (todayYmd > day273Ymd) {
    throw new Error("今シーズンの予測期間(5月末頃まで)を過ぎています。通常の予測ページをご利用ください。");
  }
  const yesterdayYmd = addDaysYmd(todayYmd, -1);

  const stations = await loadTargetStations();
  const station = stations.get(stid);
  const [params, climatology, history] = await Promise.all([
    loadCultivarParams(),
    loadClimatology(stid),
    loadHistory(stid),
  ]);
  const normals = climatologyToArray(climatology, stid);

  const [hourly, forecast] = await Promise.all([
    fetchActualTemperature(stid, fromYmd, yesterdayYmd),
    fetchForecastTemperature(station, seasonStartYear, BIAS_DAYS),
  ]);
  const actual = actualToIndexMap(hourly, seasonStartYear);
  if (actual.size === 0) throw new Error("アメダスの実測データを取得できませんでした");
  const lastObservedIndex = Math.max(...actual.keys());

  // 予報の使用範囲: 実測の最終時刻より後 〜 今日から FORECAST_DAYS 日先の0時まで
  const todayParts = [todayYmd.slice(0, 4), todayYmd.slice(4, 6), todayYmd.slice(6, 8)].map(Number);
  const forecastEndMs = Date.UTC(todayParts[0], todayParts[1] - 1, todayParts[2]) + FORECAST_DAYS * 24 * HOUR_MS;
  const forecastEndIndex = Math.min(
    TOTAL_HOURS - 1,
    Math.round((forecastEndMs - Date.UTC(seasonStartYear, 8, 1)) / HOUR_MS) - 1
  );

  // 実測と予報が重なる直近の時間帯での平均差(アメダス − 予報)
  let biasSum = 0;
  let biasCount = 0;
  for (const [idx, t] of forecast) {
    if (idx > lastObservedIndex || idx <= lastObservedIndex - BIAS_DAYS * 24) continue;
    if (!actual.has(idx)) continue;
    biasSum += actual.get(idx) - t;
    biasCount++;
  }
  const bias = biasCount > 0 ? biasSum / biasCount : 0;
  const applyBias = biasCorrect && biasCount > 0 ? bias : 0;

  // 実測 → 予報 までの共通部分(長さ forecastEndIndex+1)
  let lastForecastIndex = lastObservedIndex;
  const head = new Array(forecastEndIndex + 1);
  for (let idx = 0; idx <= forecastEndIndex; idx++) {
    if (idx <= lastObservedIndex) {
      head[idx] = actual.has(idx) ? actual.get(idx) : normals[idx]; // 欠測は平年値
    } else if (forecast.has(idx)) {
      head[idx] = forecast.get(idx) + applyBias;
      lastForecastIndex = idx;
    } else {
      head[idx] = normals[idx];
    }
  }
  const horizonIndex = Math.max(lastObservedIndex, lastForecastIndex);

  // 過去年ごとに残り期間を当てはめて計算 + 参考として平年値で計算
  const years = history.seasonStartYears;
  const scenarios = years.map((y) => {
    const hist = history.values[y];
    const temps = new Array(TOTAL_HOURS);
    for (let idx = 0; idx < TOTAL_HOURS; idx++) {
      if (idx <= horizonIndex) temps[idx] = head[idx];
      else temps[idx] = hist[idx] === null || hist[idx] === undefined ? normals[idx] : hist[idx] / 10;
    }
    return { label: y, temps, reference: false };
  });
  const refTemps = normals.map((n, idx) => (idx <= horizonIndex ? head[idx] : n));
  scenarios.push({ label: "平年値", temps: refTemps, reference: true });

  const results = {}; // 品種 -> [{label, reference, bloomStartIndex, fullBloomIndex}]
  for (const [name, p] of Object.entries(params)) {
    results[name] = scenarios.map((sc) => {
      const r = accumulate(sc.temps, TOTAL_HOURS, 0, p); // 全期間をtempsどおりに計算
      return { label: sc.label, reference: sc.reference, bloomStartIndex: r.bloomStartIndex, fullBloomIndex: r.fullBloomIndex };
    });
  }

  const stats = {};
  for (const [name, rows] of Object.entries(results)) {
    const past = rows.filter((r) => !r.reference);
    stats[name] = {
      bloomStart: summarize(past.map((r) => r.bloomStartIndex)),
      fullBloom: summarize(past.map((r) => r.fullBloomIndex)),
    };
  }

  return {
    stid,
    calcYear,
    seasonStartYear,
    years,
    results,
    stats,
    lastObservedIndex,
    horizonIndex,
    bias,
    biasCount,
    biasApplied: applyBias !== 0,
  };
}

// ---------------------------------------------------------------------------
// 表示
// ---------------------------------------------------------------------------

function dateCellFor(seasonStartYear, s) {
  if (s.n === 0) return { primary: "期間内に到達せず", range: null };
  const primary = formatDate(indexToDate(seasonStartYear, s.median));
  const range =
    s.min !== s.max
      ? `（${formatDate(indexToDate(seasonStartYear, s.min))}〜${formatDate(indexToDate(seasonStartYear, s.max))}）`
      : null;
  return { primary, range };
}

function fmtIdx(seasonStartYear, idx) {
  return idx === null ? "—" : formatDate(indexToDate(seasonStartYear, idx));
}

function renderResults(res) {
  el("result-section").classList.remove("hidden");

  const tbody = el("result-tbody");
  tbody.innerHTML = "";
  for (const [name, st] of Object.entries(res.stats)) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.textContent = name;
    tr.append(
      tdName,
      renderDateCell(dateCellFor(res.seasonStartYear, st.bloomStart)),
      renderDateCell(dateCellFor(res.seasonStartYear, st.fullBloom))
    );
    tbody.appendChild(tr);
  }

  const obsEnd = formatDate(indexToDate(res.seasonStartYear, res.lastObservedIndex));
  const fcEnd = formatDate(indexToDate(res.seasonStartYear, res.horizonIndex));
  let meta = `実測: 〜${obsEnd} ／ 予報: 〜${fcEnd} ／ それ以降: 過去${res.years.length}年の気温を当てはめ`;
  if (res.biasCount > 0) {
    const sign = res.bias >= 0 ? "+" : "";
    meta += ` ／ 直近${BIAS_DAYS}日の予報とのずれ: アメダスが予報より${sign}${res.bias.toFixed(1)}℃`;
    meta += res.biasApplied ? "（補正済み）" : "（補正なし）";
  }
  el("result-meta").textContent = meta;

  // 年ごとの表
  const ytbody = el("year-tbody");
  ytbody.innerHTML = "";
  const names = Object.keys(res.results);
  const nRows = res.results[names[0]].length;
  for (let i = 0; i < nRows; i++) {
    const tr = document.createElement("tr");
    const first = res.results[names[0]][i];
    if (first.reference) tr.className = "ref-row";
    const th = document.createElement("td");
    th.textContent = first.reference ? "平年値（参考）" : `${first.label + 1}年春の気温`;
    tr.appendChild(th);
    for (const name of names) {
      const r = res.results[name][i];
      for (const key of ["bloomStartIndex", "fullBloomIndex"]) {
        const td = document.createElement("td");
        td.textContent = fmtIdx(res.seasonStartYear, r[key]);
        tr.appendChild(td);
      }
    }
    ytbody.appendChild(tr);
  }

  renderStripChart(res);
}

// 品種×(開花始/満開)ごとに、過去年の結果の点・最早〜最遅の線・中央値のしるしを描く
function renderStripChart(res) {
  const container = el("strip-chart");
  container.innerHTML = "";
  const legend = el("strip-legend");
  legend.innerHTML = "";

  const rows = [];
  for (const [name, list] of Object.entries(res.results)) {
    for (const [key, label, dash] of [
      ["bloomStartIndex", "開花始", "6 4"],
      ["fullBloomIndex", "満開", null],
    ]) {
      const pastVals = list.filter((r) => !r.reference).map((r) => r[key]);
      const st = summarize(pastVals);
      if (st.n === 0) continue;
      rows.push({ name, label, dash, st, pastVals, ref: list.find((r) => r.reference)?.[key] ?? null });
    }
  }
  if (rows.length === 0) {
    container.textContent = "予測期間内に開花に到達しないため、グラフを表示できません。";
    return;
  }

  let lo = Infinity, hi = -Infinity;
  for (const r of rows) {
    lo = Math.min(lo, r.st.min);
    hi = Math.max(hi, r.st.max);
    if (r.ref !== null) {
      lo = Math.min(lo, r.ref);
      hi = Math.max(hi, r.ref);
    }
  }
  const pad = Math.max(24, Math.round((hi - lo) * 0.08));
  lo -= pad;
  hi += pad;

  const width = 720;
  const rowH = 44;
  const margin = { top: 12, right: 20, bottom: 32, left: 110 };
  const height = margin.top + rowH * rows.length + margin.bottom;
  const plotW = width - margin.left - margin.right;
  const x = (idx) => margin.left + ((idx - lo) / (hi - lo)) * plotW;

  const svgNS = "http://www.w3.org/2000/svg";
  const mk = (tag, attrs = {}, text) => {
    const e = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const svg = mk("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": "過去年ごとの開花予測日の分布" });

  // x軸: 約5日間隔の目盛り(0時基準)
  const stepH = 24 * 5;
  const firstTick = Math.ceil(lo / stepH) * stepH;
  for (let t = firstTick; t <= hi; t += stepH) {
    svg.appendChild(mk("line", { x1: x(t), x2: x(t), y1: margin.top, y2: height - margin.bottom, class: "grid-line" }));
    svg.appendChild(
      mk("text", { x: x(t), y: height - margin.bottom + 18, class: "axis-label", "text-anchor": "middle" }, formatDate(indexToDate(res.seasonStartYear, t)))
    );
  }

  rows.forEach((r, i) => {
    const cy = margin.top + rowH * i + rowH / 2;
    const color = CULTIVAR_COLORS[r.name] || "#333";
    svg.appendChild(
      mk("text", { x: margin.left - 10, y: cy, class: "axis-label", "text-anchor": "end", "dominant-baseline": "middle" }, `${r.name} ${r.label}`)
    );
    const line = mk("line", { x1: x(r.st.min), x2: x(r.st.max), y1: cy, y2: cy, class: "range-bar", stroke: color });
    if (r.dash) line.setAttribute("stroke-dasharray", r.dash);
    svg.appendChild(line);
    for (const v of r.pastVals) {
      if (v === null) continue;
      svg.appendChild(mk("circle", { cx: x(v), cy, r: 4, fill: color, opacity: 0.55 }));
    }
    if (r.ref !== null) {
      svg.appendChild(mk("rect", { x: x(r.ref) - 3.5, y: cy - 3.5, width: 7, height: 7, fill: "none", stroke: color, "stroke-width": 1.5, transform: `rotate(45 ${x(r.ref)} ${cy})` }));
    }
    svg.appendChild(mk("line", { x1: x(r.st.median), x2: x(r.st.median), y1: cy - 12, y2: cy + 12, class: "median-mark", stroke: color }));
  });

  container.appendChild(svg);

  const items = [
    ["●", "過去各年の気温を当てはめた結果"],
    ["┃", "中央値"],
    ["◇", "平年値で計算した結果（参考）"],
  ];
  for (const [mark, text] of items) {
    const li = document.createElement("li");
    li.textContent = `${mark} ${text}`;
    legend.appendChild(li);
  }
}

async function handlePredict() {
  const stid = el("station-select").value;
  if (!stid) return;
  el("predict-status").textContent = "気温データを取得して計算中…";
  el("result-section").classList.add("hidden");
  el("predict-btn").disabled = true;
  try {
    const res = await predict(stid, { biasCorrect: el("bias-correct").checked });
    renderResults(res);
    el("predict-status").textContent = "";
  } catch (err) {
    el("predict-status").textContent = "エラー: " + err.message;
  } finally {
    el("predict-btn").disabled = false;
  }
}

async function init() {
  await populateStationSelect();
  const calcYear = defaultCalcYear();
  el("season-info").textContent = `対象: ${calcYear}年の開花（${calcYear - 1}年9月1日からの気温を使用）。予報は今日から約${FORECAST_DAYS}日先まで、それ以降は過去10年の気温を当てはめます。`;
  el("predict-btn").addEventListener("click", handlePredict);
}

init();
