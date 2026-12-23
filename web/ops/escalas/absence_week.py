"""Weeks with an absence: the absence replaces worked days and rest days alike.

Beyond the absent days the person keeps at most two rests. The target is soft,
because locked rests or blocked days may make it impossible, but it outranks
every optional goal: it is settled on the first legal calendar and then kept.
"""
import time

from ortools.sat.python import cp_model

from optimization import Snapshot
from runtime_settings import RANDOM_SEED

SETTLE_SECONDS = 2.0


class AbsenceWeeks:
    def __init__(self):
        self.days, self.minutes, self.minute_bound = [], [], 0

    def add(self, model, days, due, daily_minutes):
        """Record one person-week.

        `days` holds (work, [(clock minutes, clock)]) per day, `due` the days still
        owed, and `daily_minutes` the contractual day (zero for untimed people).
        """
        if due > 0:
            shortfall = model.new_int_var(0, due, "")
            model.add(shortfall >= due - sum(work for work, _ in days))
            self.days.append(shortfall)
        # A short clock must not replace the contractual day without a reason. A
        # date that only admits shorter clocks asks for no more than its longest.
        owed = [(min(daily_minutes, max(size for size, _ in clocks)), work)
                for work, clocks in days if daily_minutes and clocks]
        if owed:
            bound = sum(size for size, _ in owed)
            deficit = model.new_int_var(0, bound, "")
            model.add(deficit >= sum(size * work for size, work in owed)
                      - sum(size * clock for _, clocks in days for size, clock in clocks))
            self.minutes.append(deficit)
            self.minute_bound += bound

    def settle(self, model, variables, values, deadline, control=None):
        """Lower the shortfalls of the incumbent and forbid later goals to raise them."""
        if not self.days and not self.minutes:
            return values
        # One missing day always costs more than every missing minute together.
        cost = sum(self.days) * (self.minute_bound + 1) + sum(self.minutes)
        current = Snapshot(values).value(cost)
        remaining = min(SETTLE_SECONDS, deadline - time.monotonic())
        if current and remaining >= 0.1:
            model.minimize(cost)
            model.clear_hints()
            for variable in variables:
                model.add_hint(variable, values[variable.index])
            engine = cp_model.CpSolver()
            engine.parameters.max_time_in_seconds = remaining
            engine.parameters.num_workers = 1
            engine.parameters.random_seed = RANDOM_SEED
            status = engine.solve(model) if control is None else control.solve(engine, model)
            if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) and engine.value(cost) < current:
                values = {variable.index: engine.value(variable) for variable in variables}
                current = engine.value(cost)
            model.clear_objective()
        model.add(cost <= current)
        return values
