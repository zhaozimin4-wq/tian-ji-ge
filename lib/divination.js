"use strict";
/**
 * 天机阁占卜核心（零依赖）：
 * - 八字四柱 / 五行 / 纳音 / 藏干 / 生肖 / 农历：自实现历法推算
 *   （年柱、月柱按节气太阳黄经定界；日柱按干支纪日锚点推算；
 *    农历经 Node 内置 Intl 中国历法换算）
 * - 太阳 / 月亮 / 上升星座：与原版相同的近似推算（月亮、上升为估算）
 * - 智谱 GLM 批语：直连 open.bigmodel.cn，密钥只来自环境变量
 */

const SIGNS = [
  { name: "白羊座", symbol: "♈", element: "火" },
  { name: "金牛座", symbol: "♉", element: "土" },
  { name: "双子座", symbol: "♊", element: "风" },
  { name: "巨蟹座", symbol: "♋", element: "水" },
  { name: "狮子座", symbol: "♌", element: "火" },
  { name: "处女座", symbol: "♍", element: "土" },
  { name: "天秤座", symbol: "♎", element: "风" },
  { name: "天蝎座", symbol: "♏", element: "水" },
  { name: "射手座", symbol: "♐", element: "火" },
  { name: "摩羯座", symbol: "♑", element: "土" },
  { name: "水瓶座", symbol: "♒", element: "风" },
  { name: "双鱼座", symbol: "♓", element: "水" },
];

function sunSignIndex(month, day) {
  const md = month * 100 + day;
  const starts = [
    [120, 10], [219, 11], [321, 0], [420, 1], [521, 2], [622, 3],
    [723, 4], [823, 5], [923, 6], [1024, 7], [1123, 8], [1222, 9],
  ];
  let idx = 9; // 1 月 1-19 日：摩羯
  for (const [start, i] of starts) if (md >= start) idx = i;
  return idx;
}

function moonSignIndex(y, m, d, hour) {
  // 近似月亮黄经：已知朔 2000-01-06 18:14 UTC，月行约 13.176°/日（估算）
  const t = Date.UTC(y, m - 1, d, hour) / 86400000;
  const t0 = Date.UTC(2000, 0, 6, 18) / 86400000;
  const lon = (((286 + (t - t0) * 13.176396) % 360) + 360) % 360;
  return Math.floor(lon / 30) % 12;
}

function risingSignIndex(sunIdx, hour) {
  // 近似：清晨 6 点太阳星座上升，上升约每 2 小时进一宫（估算）
  const steps = Math.floor(((((hour - 6) % 24) + 24) % 24) / 2);
  return (sunIdx + steps) % 12;
}

const signLabel = (i) => {
  const s = SIGNS[((i % 12) + 12) % 12];
  return s ? `${s.symbol} ${s.name}` : "";
};

/* ---------------- 八字 ---------------- */

const GAN = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
const ZHI = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"];
const GAN_ELEMENT = {
  甲: "木", 乙: "木", 丙: "火", 丁: "火", 戊: "土",
  己: "土", 庚: "金", 辛: "金", 壬: "水", 癸: "水",
};
const ZHI_ELEMENT = {
  子: "水", 丑: "土", 寅: "木", 卯: "木", 辰: "土", 巳: "火",
  午: "火", 未: "土", 申: "金", 酉: "金", 戌: "土", 亥: "水",
};
const ELEMENTS = ["木", "火", "土", "金", "水"];
const GENERATES = { 木: "火", 火: "土", 土: "金", 金: "水", 水: "木" };
const HIDE_GAN = {
  子: ["癸"], 丑: ["己", "癸", "辛"], 寅: ["甲", "丙", "戊"], 卯: ["乙"],
  辰: ["戊", "乙", "癸"], 巳: ["丙", "庚", "戊"], 午: ["丁", "己"],
  未: ["己", "丁", "乙"], 申: ["庚", "壬", "戊"], 酉: ["辛"],
  戌: ["戊", "辛", "丁"], 亥: ["壬", "甲"],
};
const NAYIN = [
  "海中金", "炉中火", "大林木", "路旁土", "剑锋金", "山头火", "涧下水",
  "城头土", "白蜡金", "杨柳木", "泉中水", "屋上土", "霹雳火", "松柏木",
  "长流水", "沙中金", "山下火", "平地木", "壁上土", "金箔金", "覆灯火",
  "天河水", "大驿土", "钗钏金", "桑柘木", "大溪水", "沙中土", "天上火",
  "石榴木", "大海水",
];
const SHENG_XIAO = ["鼠", "牛", "虎", "兔", "龙", "蛇", "马", "羊", "猴", "鸡", "狗", "猪"];

/** 太阳视黄经（度，低精度天文公式，误差约 0.01°，足够定节气界）。 */
function sunEclipticLongitude(dateUtcMs) {
  const n = dateUtcMs / 86400000 - 10957.5; // 距 J2000.0 的天数
  const rad = Math.PI / 180;
  const L = 280.46 + 0.9856474 * n;
  const g = (357.528 + 0.9856003 * n) * rad;
  const lon = L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g);
  return ((lon % 360) + 360) % 360;
}

/** 六十甲子序号 -> 干支 / 纳音 / 五行 */
function pillar(label, sexagenaryIndex) {
  const i = ((sexagenaryIndex % 60) + 60) % 60;
  const gan = GAN[i % 10];
  const zhi = ZHI[i % 12];
  return {
    label,
    ganZhi: gan + zhi,
    wuXing: GAN_ELEMENT[gan] + ZHI_ELEMENT[zhi],
    naYin: NAYIN[Math.floor(i / 2)],
    _gan: gan,
    _zhi: zhi,
  };
}

/** 农历日期与生肖：Node 内置 Intl 中国历法（full-icu，Node 18+ 默认带）。 */
function lunarInfo(y, m, d) {
  try {
    const fmt = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", {
      dateStyle: "full",
      timeZone: "UTC",
    });
    const text = fmt.format(new Date(Date.UTC(y, m - 1, d, 12)));
    // 例："2024甲辰年正月初一星期六" -> "二〇二四年正月初一"
    const match = text.match(/^(\d{4})[甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥]年(.+?)星期/);
    const digits = { 0: "〇", 1: "一", 2: "二", 3: "三", 4: "四", 5: "五", 6: "六", 7: "七", 8: "八", 9: "九" };
    let lunarDate = text.replace(/星期.*$/, "");
    let lunarYear = y;
    if (match) {
      lunarYear = Number(match[1]);
      lunarDate =
        match[1].split("").map((c) => digits[c] || c).join("") +
        "年" +
        match[2].replace("十一月", "冬月").replace("十二月", "腊月");
    }
    const shengXiao = SHENG_XIAO[(((lunarYear - 4) % 12) + 12) % 12];
    return { lunarDate, shengXiao };
  } catch {
    return { lunarDate: "", shengXiao: SHENG_XIAO[(((y - 4) % 12) + 12) % 12] };
  }
}

/**
 * 排八字命盘。birthDate/birthTime 按中国时区（UTC+8）的出生时刻理解，
 * 与原空间版一致：年柱、月柱以立春等节气为界，日柱按公历日期纪日。
 */
function buildChart(birthDate, birthTime) {
  const [y = 1990, m = 1, d = 1] = birthDate.split("-").map(Number);
  const [hh = 12, mm = 0] = birthTime.split(":").map(Number);
  if (!y || !m || !d || m > 12 || d > 31) return null;
  try {
    const utcMs = Date.UTC(y, m - 1, d, hh - 8, mm); // 中国时 -> UTC
    const lon = sunEclipticLongitude(utcMs);

    // 年柱：立春（黄经 315°）为界
    const afterLiChun = m > 2 || (m === 2 && lon >= 315);
    const pillarYear = afterLiChun ? y : y - 1;
    const yearIndex = (((pillarYear - 4) % 60) + 60) % 60;

    // 月柱：节气为界，黄经 315° 起为寅月，每 30° 进一月
    const monthOffset = Math.floor((((lon - 315) % 360) + 360) % 360 / 30); // 0=寅
    const monthZhi = (2 + monthOffset) % 12;
    const yearGan = yearIndex % 10;
    const monthGan = ((yearGan % 5) * 2 + 2 + monthOffset) % 10;
    // 由干支反推六十甲子序号（干支同奇偶）
    const sexagenary = (gan, zhi) => {
      for (let i = gan; i < 60; i += 10) if (i % 12 === zhi) return i;
      return gan;
    };

    // 日柱：锚点 2000-01-01 为戊午日（序号 54）
    const dayDiff = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(2000, 0, 1)) / 86400000);
    const dayIndex = (((54 + dayDiff) % 60) + 60) % 60;
    const dayGan = dayIndex % 10;

    // 时柱：23 时为晚子时，日柱不换、时干按次日日干起（与原版排盘一致）
    const hourZhi = Math.floor(((hh + 1) % 24) / 2);
    const hourBaseGan = hh === 23 ? (dayGan + 1) % 10 : dayGan;
    const hourGan = ((hourBaseGan % 5) * 2 + hourZhi) % 10;

    const pillars = [
      pillar("年柱", yearIndex),
      pillar("月柱", sexagenary(monthGan, monthZhi)),
      pillar("日柱", dayIndex),
      pillar("时柱", sexagenary(hourGan, hourZhi)),
    ];

    const counts = { 木: 0, 火: 0, 土: 0, 金: 0, 水: 0 };
    for (const p of pillars) {
      for (const ch of p.wuXing) if (ch in counts) counts[ch] += 1;
      for (const g of HIDE_GAN[p._zhi] || []) {
        const el = GAN_ELEMENT[g];
        if (el) counts[el] += 0.5;
      }
    }
    const dayMaster = pillars[2]._gan;
    const dayMasterElement = GAN_ELEMENT[dayMaster] || "土";
    const selfCount = counts[dayMasterElement] || 0;
    const mother = ELEMENTS.find((e) => GENERATES[e] === dayMasterElement) || "土";
    const weakest = [...ELEMENTS].sort((a, b) => counts[a] - counts[b])[0] || "水";
    const favorable = selfCount <= 2 ? `${mother}、${dayMasterElement}` : weakest;

    const { lunarDate, shengXiao } = lunarInfo(y, m, d);
    const sunIdx = sunSignIndex(m, d);
    return {
      pillars: pillars.map(({ label, ganZhi, wuXing, naYin }) => ({ label, ganZhi, wuXing, naYin })),
      dayMaster,
      dayMasterElement,
      shengXiao,
      lunarDate,
      wuXingCount: ELEMENTS.map((element) => ({ element, count: counts[element] })),
      favorable,
      sunSign: signLabel(sunIdx),
      moonSign: signLabel(moonSignIndex(y, m, d, hh)),
      risingSign: signLabel(risingSignIndex(sunIdx, hh)),
      sunElement: SIGNS[sunIdx]?.element || "",
    };
  } catch {
    return null;
  }
}

/* ---------------- 智谱 GLM 批语 ---------------- */

function symbolTexts(input) {
  const tarotText = input.tarot
    .map((c) => `${c.position}：${c.name}（${c.en}）${c.reversed ? "逆位" : "正位"}，关键词 ${c.keywords}`)
    .join("；");
  const hexText = input.hexagram
    ? `本卦 ${input.hexagram.full}（${input.hexagram.gist}），变卦 ${input.hexagram.changedFull}（${input.hexagram.changedGist}），动爻 ${
        input.hexagram.lines
          .map((l, i) => (l === 6 || l === 9 ? `第${i + 1}爻` : ""))
          .filter(Boolean)
          .join("、") || "无"
      }`
    : "未起卦";
  const chartText = input.chart
    ? `八字 ${input.chart.pillars.map((p) => p.ganZhi).join(" ")}，日主 ${input.chart.dayMaster}${input.chart.dayMasterElement}，生肖${input.chart.shengXiao}，五行 ${input.chart.wuXingCount
        .map((w) => `${w.element}${w.count}`)
        .join(" ")}，喜用参考 ${input.chart.favorable}；太阳${input.chart.sunSign}、月亮${input.chart.moonSign}、上升${input.chart.risingSign}`
    : "未排命盘";
  return { tarotText, hexText, chartText };
}

function glmPrompt(input) {
  const { tarotText, hexText, chartText } = symbolTexts(input);
  const system =
    "你是一位融汇东西方命理的资深占卜师，在「天机阁」为客人做综合解读。语气沉稳高级、有画面感，不堆砌术语，不恐吓，不承诺绝对结果，结尾留有余地。只输出一个 JSON 对象，不要代码围栏，不要任何解释文字。";
  const prompt = [
    `客人：${input.name || "有缘人"}，${input.gender}，生于 ${input.birthDate} ${input.birthTime}${input.birthPlace ? `，出生地 ${input.birthPlace}` : ""}。`,
    `所问之事（${input.topic}）：${input.question || "未明言，请就此领域给整体指引"}`,
    `占卜方式：${input.mode}`,
    `塔罗三牌阵：${tarotText || "未抽牌"}`,
    `周易卦象：${hexText}`,
    `命盘：${chartText}`,
    `请把实际出现的各系统互相印证（指出它们共同指向的主题与彼此的张力），不要逐个复述牌义卦义。严格按下面这个 JSON 骨架输出（fusion 必须是数组、恰好 3 段；advice 恰好 3 条；score 按此事势能自己评 0-100 的整数，不要照抄骨架里的示例数字）：`,
    `{"score":58,"headline":"不超过18字的判词","verdict":"100到140字的总断，写具体","fusion":[{"title":"牌与卦的互证","body":"60到90字"},{"title":"命盘底色","body":"60到90字"},{"title":"星象时机","body":"60到90字"}],"timing":"40到60字时机判断，给大致时间窗","advice":["20到35字","20到35字","20到35字"],"lucky":{"color":"幸运色","number":"幸运数字","direction":"吉利方位","item":"随身小物"}}`,
    `全部中文，内容必须贴合上面的牌、卦、命盘，不要写空泛套话。`,
  ].join("\n");
  return { system, prompt };
}

/** 把 GLM 返回的 JSON 宽容地规整成批语结构；关键字段缺失则返回 null。 */
function normalizeGlm(raw) {
  const cleaned = String(raw || "").replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data;
  try {
    data = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const headline = str(data.headline).slice(0, 24);
  const verdict = str(data.verdict);
  if (!headline || verdict.length < 25) return null;

  let fusionRaw = [];
  if (Array.isArray(data.fusion)) fusionRaw = data.fusion;
  else if (data.fusion && typeof data.fusion === "object") fusionRaw = Object.values(data.fusion);
  const fusion = fusionRaw
    .map((item, i) => {
      if (item && typeof item === "object") {
        const title = str(item.title) || str(item[`title${i + 1}`]) || `分论${i + 1}`;
        const body = str(item.body) || str(item[`body${i + 1}`]) || str(item.content);
        return { title: title.slice(0, 16), body };
      }
      return { title: `分论${i + 1}`, body: str(item) };
    })
    .filter((s) => s.body.length >= 12)
    .slice(0, 4);
  if (fusion.length === 0) return null;

  const advice = (Array.isArray(data.advice) ? data.advice : [])
    .map((a) => str(a))
    .filter(Boolean)
    .slice(0, 4);
  const luckyRaw =
    data.lucky && typeof data.lucky === "object" ? data.lucky : {};
  const scoreNum = Number(data.score);
  return {
    score: Number.isFinite(scoreNum) ? Math.max(0, Math.min(100, Math.round(scoreNum))) : 66,
    headline,
    verdict,
    fusion,
    timing: str(data.timing) || "宜在心绪安定、信息齐备之后再做决定。",
    advice: advice.length
      ? advice
      : ["把问题拆成一周内能完成的小步", "重要决定避开情绪高点", "留一分余地给变数"],
    lucky: {
      color: str(luckyRaw.color) || "月白",
      number: str(luckyRaw.number) || String(luckyRaw.number ?? "7"),
      direction: str(luckyRaw.direction) || "东南",
      item: str(luckyRaw.item) || "一枚铜钱",
    },
  };
}

/**
 * 调用智谱 GLM（默认免费模型 glm-4-flash）。
 * 失败抛带阶段前缀的 Error（如 zhipu-http-401），不含密钥内容。
 */
async function callGlm({ apiKey, model, baseUrl, system, prompt, timeoutMs = 110000 }) {
  let res;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        temperature: 0.85,
        max_tokens: 900,
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`zhipu-unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`zhipu-http-${res.status}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("zhipu-bad-json");
  }
  const content = data.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) throw new Error("zhipu-empty-content");
  return content;
}

module.exports = { buildChart, glmPrompt, normalizeGlm, callGlm };
