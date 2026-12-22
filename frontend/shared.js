// shared.js — 通常予測ページ(app.js)と予報利用ページ(forecast.js)で共有する処理。

import { WORKER_BASE } from "./config.js";
import { chillUnit, dt as growthDt } from "./flowering-model.mjs";
import { seasonDayCount } from "./season-calendar.mjs";

export const SEASON_DAYS = 273; // 9/1 〜 翌5/31相当
export const HOURS_PER_DAY = 24;
export const TOTAL_HOURS = SEASON_DAYS * HOURS_PER_DAY; // 6552

export const el = (id) => document.getElementById(id);

let targetStations = null; // Map<stid, {name, lat, lon, alt, ...}>
let cultivarParams = null; // {品種名: {tu,td,m,cur,d,gdhStart,gdhFull}}
const climatologyCache = new Map(); // stid -> climatology JSON
const historyCache = new Map(); // stid -> history JSON

// ---------------------------------------------------------------------------
// データ読み込み
// ---------------------------------------------------------------------------

export async function loadTargetStations() {
  if (targetStations) return targetStations;
  const res = await fetch("data/target-stations.json");
  const data = await res.json();
  targetStations = new Map(Object.entries(data.stations));
  return targetStations;
}

export async function loadCultivarParams() {
  if (cultivarParams) return cultivarParams;
  const res = await fetch("data/cultivar-params.json");
  const data = await res.json();
  cultivarParams = data.cultivars;
  return cultivarParams;
}

export async function loadClimatology(stid) {
  if (climatologyCache.has(stid)) return climatologyCache.get(stid);
  const res = await fetch(`data/climatology/${stid}.json`);
  if (!res.ok) throw new Error(`気候値データが見つかりません: ${stid}`);
  const data = await res.json();
  climatologyCache.set(stid, data);
  return data;
}

// 過去年ごとの毎時気温(0.1℃単位の整数)。キーは9/1起点のシーズン開始年。
export async function loadHistory(stid) {
  if (historyCache.has(stid)) return historyCache.get(stid);
  const res = await fetch(`data/history/${stid}.json`);
  if (!res.ok) throw new Error(`過去年の気温データが見つかりません: ${stid}`);
  const data = await res.json();
  historyCache.set(stid, data);
  return data;
}

export async function fetchActualTemperature(stid, fromYmd, toYmd) {
  const url = `${WORKER_BASE}/api/temperature?station=${encodeURIComponent(stid)}&from=${fromYmd}&to=${toYmd}`;
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "気温データの取得に失敗しました");
  return data.hourly; // [{year,month,day,hour,temperature}]
}

/** 実測レコード配列 → Map<時間index, 気温> */
export function actualToIndexMap(hourly, seasonStartYear) {
  const map = new Map();
  for (const rec of hourly) {
    if (rec.temperature === null) continue;
    const dayCount = seasonDayCount(seasonStartYear, rec.year, rec.month, rec.day);
    if (dayCount < 1 || dayCount > SEASON_DAYS) continue;
    map.set((dayCount - 1) * HOURS_PER_DAY + (rec.hour - 1), rec.temperature);
  }
  return map;
}

/** 気候値(normal)を時間index配列(長さTOTAL_HOURS)にする */
export function climatologyToArray(climatology, stid) {
  const arr = new Array(TOTAL_HOURS);
  for (const day of climatology.days) {
    if (day.day > SEASON_DAYS) continue;
    for (const h of day.hours) {
      arr[(day.day - 1) * HOURS_PER_DAY + (h.hour - 1)] = h.normal;
    }
  }
  for (let i = 0; i < TOTAL_HOURS; i++) {
    if (arr[i] === null || arr[i] === undefined) {
      throw new Error(`気候値が見つかりません: ${stid} idx=${i}`);
    }
  }
  return arr;
}

// ---------------------------------------------------------------------------
// 開花計算
// ---------------------------------------------------------------------------

/**
 * baseTemps(長さTOTAL_HOURS)について1時間ずつチルユニット・発育量を積算し、
 * 開花始・満開に到達した時間indexを返す。futureStartIndex以降にはalphaを加算する。
 */
export function accumulate(baseTemps, futureStartIndex, alpha, params) {
  let chill = 0;
  let growth = 0;
  let startIndex = null;
  let fullIndex = null;

  for (let idx = 0; idx < baseTemps.length; idx++) {
    const te = idx >= futureStartIndex ? baseTemps[idx] + alpha : baseTemps[idx];

    chill += chillUnit(te, params.tu, params.td, params.m);
    if (chill < 0) chill = 0;

    growth += growthDt(te, chill, params.cur, params.d);

    if (startIndex === null && growth > params.gdhStart) startIndex = idx;
    if (fullIndex === null && growth > params.gdhFull) fullIndex = idx;
  }

  return {
    bloomStartIndex: startIndex,
    fullBloomIndex: fullIndex,
    finalChillUnit: chill,
    finalGrowth: growth,
  };
}

// ---------------------------------------------------------------------------
// 表示用ユーティリティ
// ---------------------------------------------------------------------------

export function indexToDate(seasonStartYear, idx) {
  const ms = Date.UTC(seasonStartYear, 8, 1) + (idx + 1) * 3600 * 1000;
  return new Date(ms);
}

export function formatDate(date) {
  return new Intl.DateTimeFormat("ja-JP", { month: "long", day: "numeric" }).format(date);
}

/** {primary, range} から <td class="date-cell"> を作る(primary=主表示、range=（）内の補助表示) */
export function renderDateCell({ primary, range }) {
  const td = document.createElement("td");
  td.className = "date-cell";

  const primaryEl = document.createElement("div");
  primaryEl.className = "date-primary";
  primaryEl.textContent = primary;
  td.appendChild(primaryEl);

  if (range) {
    const rangeEl = document.createElement("div");
    rangeEl.className = "date-range";
    rangeEl.textContent = range;
    td.appendChild(rangeEl);
  }

  return td;
}

export const CULTIVAR_COLORS = {
  佐藤錦: "var(--series-1, #d9534f)",
  紅秀峰: "var(--series-2, #337ab7)",
};

export async function populateStationSelect() {
  const stations = await loadTargetStations();
  const select = el("station-select");
  select.innerHTML = "";
  for (const [stid, st] of stations) {
    const opt = document.createElement("option");
    opt.value = stid;
    opt.textContent = st.name;
    select.appendChild(opt);
  }
}

/** 9月以降ならその翌年の開花、9月より前なら今年の開花(=今シーズン)の年 */
export function defaultCalcYear() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const y = jst.getUTCFullYear();
  const m = jst.getUTCMonth() + 1;
  return m >= 9 ? y + 1 : y;
}
