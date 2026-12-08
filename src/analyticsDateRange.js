const MAX_ANALYTICS_RANGE_DAYS = 90;

function inclusiveRangeDays(range) {
  if (!range?.[0] || !range?.[1]) return 0;
  return Math.abs(range[1].clone().startOf('day').diff(range[0].clone().startOf('day'), 'days')) + 1;
}

function updateAnalyticsRangeDraft(previousRange, nextRange, changedEndpoint) {
  const endpoint = changedEndpoint === 'end' ? 'end' : 'start';
  const [start = null, end = null] = Array.isArray(nextRange) ? nextRange : [];
  const normalized = [start || null, end || null];

  if (start && end) {
    if (inclusiveRangeDays(normalized) <= MAX_ANALYTICS_RANGE_DAYS) {
      return { range: normalized, complete: true, activeEndpoint: endpoint, error: '' };
    }

    const previous = Array.isArray(previousRange) ? previousRange : [];
    const anchor = endpoint === 'start' ? previous[1] : previous[0];
    const candidate = normalized.find(date => date && (!anchor || !date.isSame(anchor, 'day')))
      || (endpoint === 'start' ? start : end);
    const draft = endpoint === 'start' ? [candidate, null] : [null, candidate];
    return {
      range: draft,
      complete: false,
      activeEndpoint: endpoint === 'start' ? 'end' : 'start',
      error: '所选日期与另一端间隔超过 90 天，已保留刚选日期，请选择 90 天内的另一端。',
    };
  }

  return {
    range: normalized,
    complete: false,
    activeEndpoint: start ? 'end' : end ? 'start' : null,
    error: '',
  };
}

function isDateOutsideAnalyticsRange(current, draftRange, activeEndpoint) {
  if (!current || !Array.isArray(draftRange) || !activeEndpoint) return false;
  const anchor = activeEndpoint === 'start' ? draftRange[1] : draftRange[0];
  if (!anchor) return false;
  const daysApart = Math.abs(current.clone().startOf('day').diff(anchor.clone().startOf('day'), 'days'));
  return daysApart >= MAX_ANALYTICS_RANGE_DAYS;
}

module.exports = {
  MAX_ANALYTICS_RANGE_DAYS,
  inclusiveRangeDays,
  updateAnalyticsRangeDraft,
  isDateOutsideAnalyticsRange,
};
