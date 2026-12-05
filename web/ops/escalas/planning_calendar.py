"""Civil planning weeks, independent of solver settings and employee rules."""
from datetime import date, timedelta
import re

_MISSING = object()
_FIRST_PLANNING_DATE = date(2000, 1, 1)
_LAST_PLANNING_DATE = date(2099, 12, 31)
_DECEMBER_CUTOVER_START = "2026-12-01"
_DECEMBER_CUTOVER_END = "2026-12-31"
ICARAIMA_DECEMBER_CLOSING_WEEK = ('2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31')
_ICARAIMA_DECEMBER_REST_DATES = ICARAIMA_DECEMBER_CLOSING_WEEK[1:4]


def planning_week_starts_on(data=_MISSING):
    """Only omitted metadata is legacy Monday; malformed inputs must fail."""
    if data is _MISSING:
        data = {}
    if not isinstance(data, dict):
        raise ValueError('INVALID_PLANNING_WEEK')
    value = data.get('planningWeekStartsOn', 'MONDAY')
    if value not in ('MONDAY', 'SUNDAY'):
        raise ValueError('INVALID_PLANNING_WEEK')
    return value


def _civil(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:19|20)\d{2}-\d{2}-\d{2}', value):
        raise ValueError('INVALID_CIVIL_DATE')
    return date.fromisoformat(value)


def _week_offset(day, convention):
    return (day.weekday() + 1) % 7 if convention == 'SUNDAY' else day.weekday()


def planning_week_start(value, calendar=_MISSING):
    day = _civil(value)
    return (day - timedelta(days=_week_offset(day, planning_week_starts_on(calendar)))).isoformat()


def planning_week_end(value, calendar=_MISSING):
    day = _civil(value)
    # The surrounding week may start in 1899; do not reparse that intermediate date.
    return (day + timedelta(days=6 - _week_offset(day, planning_week_starts_on(calendar)))).isoformat()


def _horizon_length(first, last, convention):
    length = (last - first).days + 1
    if (first < _FIRST_PLANNING_DATE or last > _LAST_PLANNING_DATE
            or not 7 <= length <= 42 or length % 7
            or _week_offset(first, convention) != 0 or _week_offset(last, convention) != 6):
        raise ValueError('INVALID_PLANNING_HORIZON')
    return length


def is_civil_month_period(data):
    first, last = _civil(data.get('startDate')), _civil(data.get('endDate'))
    return ('periodMode' not in data and _FIRST_PLANNING_DATE <= first <= last <= _LAST_PLANNING_DATE
            and first.day == 1 and first.year == last.year and first.month == last.month
            and (last + timedelta(days=1)).day == 1)


def is_payroll_period(data):
    if data.get('periodMode') != 'PAYROLL_21_20':
        return False
    first, last = _civil(data.get('startDate')), _civil(data.get('endDate'))
    return (_FIRST_PLANNING_DATE <= first <= last <= _LAST_PLANNING_DATE
            and last.day == 20 and first == (last.replace(day=1) - timedelta(days=1)).replace(day=21))


def is_monthly_planning_period(data):
    return is_payroll_period(data) if 'periodMode' in data else is_civil_month_period(data)


def is_december_cutover(data):
    return ('periodMode' not in data and planning_week_starts_on(data) == 'SUNDAY'
            and data.get('startDate') == _DECEMBER_CUTOVER_START
            and data.get('endDate') == _DECEMBER_CUTOVER_END)


def icaraima_december_rest_dates(data):
    """The additional regular rest applies only after Icaraíma's closed Sunday."""
    branch = data.get('branchCode')
    if (isinstance(branch, str) and branch.strip().lstrip('0') == '2'
            and is_december_cutover(data) and data.get('generationMode') != 'HOURS_ONLY'
            and ICARAIMA_DECEMBER_CLOSING_WEEK[0] in data['policy']['closedDates']):
        return _ICARAIMA_DECEMBER_REST_DATES
    return ()


def planning_weeks(data):
    """Aligned weeks, clipping the edges of civil months and payroll periods."""
    convention = planning_week_starts_on(data)
    first, last = _civil(data.get('startDate')), _civil(data.get('endDate'))
    if 'periodMode' in data:
        if not is_payroll_period(data) or 'visibleMonth' in data:
            raise ValueError('INVALID_PAYROLL_PERIOD')
    elif not is_civil_month_period(data):
        _horizon_length(first, last, convention)
    weeks = []
    while first <= last:
        end = min(last, first + timedelta(days=6 - _week_offset(first, convention)))
        days = [(first + timedelta(days=offset)).isoformat() for offset in range((end - first).days + 1)]
        weeks.append({'startDate': days[0], 'endDate': days[-1], 'dates': days})
        first = end + timedelta(days=1)
    return weeks


def planning_month_period(month, calendar=_MISSING):
    if not isinstance(month, str) or not re.fullmatch(r'20\d{2}-(?:0[1-9]|1[0-2])', month):
        raise ValueError('INVALID_PLANNING_MONTH')
    convention = planning_week_starts_on(calendar)
    if month == _DECEMBER_CUTOVER_START[:7] and convention == 'SUNDAY':
        return {'startDate': _DECEMBER_CUTOVER_START, 'endDate': _DECEMBER_CUTOVER_END}
    first = _civil(month + '-01')
    last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
    start = first - timedelta(days=_week_offset(first, convention))
    end = last + timedelta(days=6 - _week_offset(last, convention))
    # Validate without allocating and discarding a second copy of the daily calendar.
    _horizon_length(start, end, convention)
    return {'startDate': start.isoformat(), 'endDate': end.isoformat()}
