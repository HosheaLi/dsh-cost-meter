/**
 * 中国法定节假日的订阅同步。
 *
 * 价目规则里「不含中国法定节假日」这一条必须有放假日期表才能落地，而放假安排每年由
 * 国办发文、逐年变化，硬编码一份必然过期。这里接一个社区维护的订阅源：
 *
 *   https://github.com/NateScarlet/holiday-cn —— 按年发布 `YYYY.json`，
 *   结构 `{ year, papers[], days: [{ name, date, isOffDay }] }`，`papers` 直接给出
 *   国办发文链接，可追溯到官方原文。
 *
 * 只取 `isOffDay === true` 的日期：调休上班的周六/周日（`isOffDay: false`）按官方口径
 * 仍是周末，本来就空闲，不需要单独建模。
 *
 * @module dsh-cost-meter/holidays
 */

/** 订阅源的按年 JSON 地址。 */
export function holidayUrl(year) {
  return `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 解析一份年度放假 JSON。
 *
 * @param text - JSON 原文。
 * @param year - 期望的年份；与文件内容不符时抛错（防止拿到别的年份的数据）。
 * @returns `{ year, papers, days }`，`days` 是升序的放假日期（`YYYY-MM-DD`）。
 * @throws 结构不合法、年份不符时抛错 —— 宁可不同步，也不写进一张错表。
 */
export function parseHolidayYear(text, year) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('节假日订阅源返回的不是 JSON');
  }
  if (payload === null || typeof payload !== 'object') throw new Error('节假日订阅源结构异常');
  if (payload.year !== year) throw new Error(`节假日订阅源年份不符：期望 ${year}，实际 ${String(payload.year)}`);
  if (!Array.isArray(payload.days)) throw new Error('节假日订阅源缺少 days 数组');

  const days = [];
  for (const entry of payload.days) {
    if (entry === null || typeof entry !== 'object') continue;
    if (entry.isOffDay !== true) continue;
    if (typeof entry.date !== 'string' || !DATE_PATTERN.test(entry.date)) {
      throw new Error(`节假日日期格式异常：${JSON.stringify(entry.date)}`);
    }
    days.push(entry.date);
  }
  if (days.length === 0) throw new Error(`节假日订阅源里 ${year} 年没有任何放假日`);
  days.sort();
  return {
    year,
    papers: Array.isArray(payload.papers) ? payload.papers.filter((item) => typeof item === 'string') : [],
    days: [...new Set(days)],
  };
}

/**
 * 把多年的放假日期并成一张集合（价目段的 `holidays` 字段）。
 * @param years - {@link parseHolidayYear} 的结果数组。
 * @returns 升序去重的日期数组。
 */
export function mergeHolidays(years) {
  const days = new Set();
  for (const item of years) for (const day of item.days) days.add(day);
  return [...days].sort();
}

/**
 * 判断某个日期是否在订阅到的放假表里。
 * @param days - 放假日期数组。
 * @param date - `YYYY-MM-DD`。
 * @returns 是否放假。
 */
export function isHoliday(days, date) {
  return Array.isArray(days) && days.includes(date);
}
