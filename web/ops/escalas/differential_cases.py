"""Casos sintéticos para o teste diferencial entre o modelo do processador e o verificador TypeScript.

Só para desenvolvimento e CI (não entra na imagem de produção). Cada semente gera uma instância,
resolve com o processador e monta grades candidatas (soluções, mutações, grades aleatórias e
soluções do modelo sem uma das regras). Para cada grade, o "oráculo" fixa todas as decisões no
próprio modelo CP-SAT montado por solver.py e diz se ele a aceita e quais regras ela quebra.
A comparação com o verificador é feita por scripts/escalas/verify-differential.mjs.

Uso: python differential_cases.py --start 0 --count 100 [--real-solve-seconds 3]
"""
import argparse
import ast
import calendar
import json
import random
import sys
from contextlib import contextmanager
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path

from ortools.sat.python import cp_model

import planning_calendar
import policy_reference
import roster_records
import runtime_settings
import shift_rules
import solver

HERE = Path(__file__).resolve().parent


# ------------------------------------------------------------------ identificação das regras

# (regra, trecho do código) na ordem de avaliação. O texto examinado é
# "arquivo:função | condições `if` que envolvem a linha | instrução".
RULE_PATTERNS = (
    ("INDISPONIVEL_TURNO", r"current\[sid\] == 0"),
    ("INDISPONIVEL_SEM_HORARIO", r"add_person_days \|.*untimed.*\| .*work\[key\] == 0"),
    ("ESTRUTURA_TURNO", r"work\[key\] == sum\(current"),
    ("ESTRUTURA_DIA", r"work\[key\] \+ off\[key\] =="),
    ("SABADO_SEM_FOLGA", r"saturday_rest_forbidden"),
    ("SOMENTE_HORARIOS", r"HOURS_ONLY.*\| .*(off|work)\[key\] == int\(old"),
    ("FIM_DE_SEMANA_FIXO", r"off\[key\] == int\(weekday >= 5 or closed\)"),
    ("FOLGA_FIXA", r"fixedOffDays.*\| .*off\[key\] == 1\)"),
    ("FERIADO_DEZEMBRO", r"december_holiday_rest_forbidden"),
    ("FERIADO_ABERTO_SEM_FOLGA", r"holiday_rest_forbidden"),
    ("BLOQUEIO", r"add_person_days \|.*(historical or old\.get\('locked'\)).*\| "),
    ("FDS_FIXO_DIAS", r"add_weekly_rules \|.*(?<!not )(?<!not \()fixed_weekend.*\| .*(\)+ <= 5 - len\(boundary_work\)|== max\(0, 2 - closed_sundays\))"),
    ("FDS_FIXO_CARGA", r"add_weekly_rules \|.*available_weekdays.*\| .*weekly_target - boundary_minutes"),
    ("TRANSICAO_UMA_FOLGA", r"add_linear_constraint\(rests, 1, 2\)"),
    ("SEMANA_DIAS_TRABALHO", r"== work_target - len\(boundary_work\)"),
    ("SEMANA_FOLGAS", r"== rests\)"),
    ("SEMANA_CARGA_EXATA", r"not holiday_workday_reduction.*\| .*== weekly_target - boundary_minutes"),
    ("SEMANA_PARCIAL_DIAS", r"add_weekly_rules \|.*\| .*work\[pid, d\] for d in group\)+ <= 5 - len\(boundary_work\)"),
    ("SEMANA_CORTADA_FOLGAS", r"_cut_week_rests \|"),
    ("MISTA42_DOIS_LONGOS", r"mixed_long_shifts.*(<=|==) 2 - boundary_long"),
    ("SEMANA_CARGA_MAXIMA", r"<= \(minutes_limit if complete_boundary"),
    ("ABSENCE_AUX", r"absence_week\.py"),
    ("AUXILIAR", r"add_person_days \|.*\| .*changed_person >= term"),
    ("PADRAO_VARIAVEL", r"add_variable_rest_constraints"),
    ("FOLGAS_SEGUIDAS", r"_variable_rest_streaks"),
    ("TRABALHO_SEGUIDO", r"_streaks \|.*sum\(terms\) <= maximum"),
    # Guardas criadas depois da primeira solução, só para a otimização não piorar a semente.
    ("GUARDA_OTIMIZACAO", r"_preserve_opening_pair_limits \||cutover_score <=|_preserve_daily_timed_presence \|"),
    ("DOMINGOS_SEGUIDOS", r"_streaks \|.*for d in window\)+ <= maximum"),
    ("INTERJORNADA", r"_rest \|.*minInterShiftMinutes"),
    ("DESCANSO_SEMANAL", r"_rest \|.*minWeeklyRestMinutes"),
    ("TURNO_SOBRE_FOLGA", r"_civil_rest \|.*\| .*(variable \+ off\[pid, occupied\]|variable == 0|off\[pid, occupied\] == 0)"),
    ("FIM_DE_SEMANA_AUX", r"_civil_rest \|.*\| .*present == 0"),
    ("DOMINGOS_OCUPADOS", r"_civil_rest \|.*occupied_weekends\[d\] for d in group\)+ <= cap"),
    ("CONSECUTIVA", r"add_consecutive_rests \|.*CONSECUTIVE.*\| .*regular_rest <= sum\(neighbors\)"),
    ("CONSECUTIVA", r"add_consecutive_rests \|.*\| .*pair_follows \+ off"),
    ("CONSECUTIVA_FRONTEIRA", r"add_consecutive_rests \|.*first_rest.*\| .*off\[pid, dates\[-1\]\] == 1"),
    ("CONSECUTIVA_FRONTEIRA", r"add_consecutive_rests \|.*_published_rest_awaits_pair.*\| .*off\[pid, first_day\] == 1"),
    ("COBERTURA_MINIMA", r"_coverage \|"),
)
AUXILIARY = {"AUXILIAR", "ABSENCE_AUX", "FIM_DE_SEMANA_AUX"}


@lru_cache(maxsize=None)
def _tree(path):
    source = Path(path).read_text(encoding="utf-8")
    return ast.parse(source)


@lru_cache(maxsize=None)
def _describe_site(path, line):
    """"arquivo:função | ifs | instrução" da linha que criou uma restrição."""
    best = []

    def visit(node, trail):
        for child in ast.iter_child_nodes(node):
            start, end = getattr(child, "lineno", None), getattr(child, "end_lineno", None)
            if start is not None and not start <= line <= end:
                continue
            visit(child, [*trail, child])
        if len(trail) > len(best):
            best[:] = trail

    visit(_tree(path), [])
    function, conditions, statement = "", [], None
    for position, node in enumerate(best):
        if isinstance(node, ast.FunctionDef):
            function, conditions = node.name, []
        elif isinstance(node, ast.If):
            test = ast.unparse(node.test)
            following = best[position + 1] if position + 1 < len(best) else None
            conditions.append(f"not ({test})" if following in node.orelse else test)
        if isinstance(node, ast.stmt) and not isinstance(node, (ast.If, ast.For, ast.While, ast.FunctionDef, ast.With, ast.Try)):
            statement = node
    text = ast.unparse(statement) if statement is not None else ""
    return f"{Path(path).name}:{function} | {' && '.join(conditions)} | {text}"


def classify(path, line):
    import re
    description = _describe_site(path, line)
    for rule, pattern in RULE_PATTERNS:
        if re.search(pattern, description):
            return rule
    raise AssertionError(f"Restrição do processador sem regra mapeada ({Path(path).name}:{line}): {description}")


# ------------------------------------------------------------------ captura do modelo

class _Captured(Exception):
    pass


class Model:
    def __init__(self, parts):
        (self.model, self.employees, self.dates, self.off, self.work, self.choices,
         self.active, self.baseline, self.metrics, self.policy) = parts[:10]
        self.sites = {}


def capture(data):
    """Monta o modelo exatamente como solve() o faz e interrompe antes da busca."""
    sites = {}
    originals = {name: getattr(cp_model.CpModel, name) for name in ("add", "add_linear_constraint")}
    hooks = solver._feasibility_hints

    def tagged(original):
        def method(model, *args, **kwargs):
            before = len(model.proto.constraints)
            result = original(model, *args, **kwargs)
            frame = sys._getframe(1)
            while frame and Path(frame.f_code.co_filename).resolve().parent != HERE:
                frame = frame.f_back
            if frame and Path(frame.f_code.co_filename).name != Path(__file__).name:
                rule = classify(frame.f_code.co_filename, frame.f_lineno)
                for index in range(before, len(model.proto.constraints)):
                    sites[index] = rule
            return result
        return method

    def stop(model, employees, dates, off, work, choices, active, baseline, metrics, policy, *args, **kwargs):
        raise _Captured(Model((model, employees, dates, off, work, choices, active, baseline, metrics, policy)))

    for name, original in originals.items():
        setattr(cp_model.CpModel, name, tagged(original))
    solver._feasibility_hints = stop
    try:
        response = solver.solve(json.loads(json.dumps(data)))
    except _Captured as found:
        built = found.args[0]
        built.sites = sites
        return built, None
    finally:
        for name, original in originals.items():
            setattr(cp_model.CpModel, name, original)
        solver._feasibility_hints = hooks
    return None, response


# ------------------------------------------------------------------ oráculo

def _engine(seed=1):
    engine = cp_model.CpSolver()
    engine.parameters.num_workers = 1
    engine.parameters.random_seed = seed
    engine.parameters.max_deterministic_time = 5.0
    return engine


def _set_domain(model, variable, value):
    domain = model.proto.variables[variable.index].domain
    domain.clear()
    domain.extend([value, value])


def _relaxable(model, index):
    # Uma regra sem nenhuma variável (por exemplo, a carga de uma semana em que nenhum turno é
    # oferecido) vira um OU vazio, falso por si só; sem poder desligá-lo o oráculo não a nomeia.
    constraint = model.proto.constraints[index]
    return constraint.has_linear() or constraint.has_bool_or() and not constraint.bool_or.literals


def _solve_with(built, fixed, enforced_off):
    """Viável com as decisões fixas, ignorando as regras em `enforced_off`?"""
    clone = built.model.clone()
    for variable, value in fixed:
        _set_domain(clone, variable, value)
    if enforced_off:
        never = clone.new_bool_var("never")
        _set_domain(clone, never, 0)
        for index, rule in built.sites.items():
            if rule in enforced_off and _relaxable(clone, index):
                clone.proto.constraints[index].enforcement_literal.append(never.index)
    status = _engine().solve(clone)
    assert status in (cp_model.OPTIMAL, cp_model.FEASIBLE, cp_model.INFEASIBLE), status
    return status != cp_model.INFEASIBLE


def _violated(built, fixed):
    """Regras do modelo que a grade quebra (conjunto mínimo por remoção)."""
    rules = sorted(set(built.sites.values()))
    with_core = built.model.clone()
    for variable, value in fixed:
        _set_domain(with_core, variable, value)
    literals = {}
    for rule in rules:
        literals[rule] = with_core.new_bool_var(f"rule:{rule}")
    for index, rule in built.sites.items():
        if _relaxable(with_core, index):
            with_core.proto.constraints[index].enforcement_literal.append(literals[rule].index)
    by_index = {literal.index: rule for rule, literal in literals.items()}
    suspects, ignored = set(), set()
    while True:
        attempt = with_core.clone()
        attempt.clear_assumptions()
        for rule, literal in literals.items():
            if rule in ignored:
                _set_domain(attempt, literal, 0)
        attempt.add_assumptions([attempt.get_bool_var_from_proto_index(literal.index)
                                 for rule, literal in literals.items() if rule not in ignored])
        engine = _engine()
        status = engine.solve(attempt)
        if status != cp_model.INFEASIBLE:
            assert status in (cp_model.OPTIMAL, cp_model.FEASIBLE), status
            break
        core = {by_index[index] for index in engine.sufficient_assumptions_for_infeasibility()
                if index in by_index} - ignored
        if not core:
            core = set(rules) - ignored
        assert core, "modelo inviável mesmo sem nenhuma regra"
        suspects |= core
        ignored |= core
    # Um núcleo pode trazer regra não violada: cada suspeita é conferida sozinha
    # contra o resto do modelo sem as demais suspeitas.
    broken = {rule for rule in suspects if not _solve_with(built, fixed, suspects - {rule})}
    return sorted(broken or suspects)


def shift_reasons(built, data, pid, day, sid):
    """Por que o modelo nem oferece este turno nesta data."""
    person = next(item for item in built.employees if item["id"] == pid)
    shift = next(item for item in data["shifts"] if item["id"] == sid)
    policy = built.policy
    metrics = built.metrics[sid]
    paid = metrics[0]
    reasons = []
    mixed = (data["defaultWeeklyHours"] == 42 and person["sector"] in data.get("mixed42Sectors", [])
             and person["weeklyHours"] == 42 and person.get("simulationDailyMinutes") is None
             and policy_reference.effective_weekly_hours(person, planning_calendar.planning_week_end(day, data)) == 42)
    closing = data.get("storeClosingMinutes")
    fixed = person.get("fixedImportedShiftId")
    manual = person.get("manualShiftByDate", {}).get(day)
    old = built.baseline.get((pid, day), {})
    normal = [fixed] if fixed in person["shiftIds"] else person["shiftIds"]
    if data.get("generationMode") == "REST_ONLY" and fixed not in person["shiftIds"]:
        seen, normal = set(), []
        for item in person["shiftIds"]:
            if built.metrics[item][0] not in seen:
                seen.add(built.metrics[item][0])
                normal.append(item)
    allowed = [manual] if manual is not None else list(normal)
    preserved = data.get("generationMode") == "HOURS_ONLY" and roster_records._has_reduced_clock(person)
    if preserved:
        # "Só horários" com jornada parcial mantém o relógio salvo daquele dia.
        allowed = [old.get("shiftId")] if old.get("kind") == "WORK" else []
    if old.get("locked") and old.get("kind") == "WORK" and manual is None:
        allowed.append(old.get("shiftId"))
    if sid not in allowed:
        reasons.append("PRESERVADO" if preserved else "MANUAL" if manual is not None
                       else "NAO_PERMITIDO" if sid not in person["shiftIds"]
                       else "REFERENCIA_FIXA")
    if closing is not None and any(part["start"] < 0 or part["end"] > closing for part in shift["segments"]):
        reasons.append("FECHAMENTO")
    if shift_rules.exceeds_work_block_limit(shift):
        reasons.append("BLOCO_MAIOR_QUE_5H")
    stage = "second" if day >= policy_reference.TRANSITION_40_DATE else "first" if day >= policy_reference.TRANSITION_42_DATE else "before"
    ceiling = policy_reference.REFERENCE["dailyMinutes"][stage]
    long_turn = mixed and paid == 540 and solver._is_mixed_42_long_shift(shift)
    if mixed and paid != 480 and not long_turn:
        reasons.append("MISTA42_DURACAO")
    if not long_turn and paid > min(policy["dailyLimitMinutes"], ceiling):
        reasons.append("LIMITE_DIARIO")
    ordinary = 480 if stage == "before" else ceiling
    if paid > ordinary and not policy["compensationAuthorized"] and not policy.get("_simulation"):
        reasons.append("COMPENSACAO")
    first, last = shift["segments"][0]["start"], shift["segments"][-1]["end"]
    meal = max([part["end"] - part["start"] for part in shift["segments"]
                if part["kind"] == "BREAK" and part["start"] > first and part["end"] < last], default=0)
    if paid > 360 and meal > shift_rules.maximum_meal_minutes(policy, day) and not policy.get("_simulation") and not long_turn:
        reasons.append("INTERVALO_EXCESSIVO")
    flex = policy.get("_simulation") and (paid <= 270 or policy.get("allowShortMealSimulation") is True)
    required = policy["minMealMinutes"] if paid > 360 else (15 if paid > 240 and not flex else 0)
    if required and meal < required:
        reasons.append("INTERVALO_CURTO")
    return reasons


def oracle(built, data, roster):
    """(aceita, regras quebradas, parcial) para uma grade completa {(pid, dia): (tipo, turno, bloqueado)}.

    `parcial`: o modelo nem oferece algum turno da grade, então as demais regras não foram avaliadas.
    """
    broken, fixed, offered = set(), [], True
    holidays = solver.closed_holiday_dates(built.policy) - set(built.policy.get("_workbookHistoryDates", ()))
    for key, variable in built.off.items():
        kind, sid, _locked = roster[key]
        pid, day = key
        old = built.baseline.get(key, {})
        if kind == "WORK":
            if sid not in built.choices[key]:
                person = next(item for item in built.employees if item["id"] == pid)
                if solver.has_no_clock(person):
                    broken.add("MODO_HORARIO")
                else:
                    reasons = shift_reasons(built, data, pid, day, sid)
                    assert reasons, f"turno {sid} não oferecido sem motivo conhecido em {day}: {person}"
                    broken.update("TURNO_" + reason for reason in reasons)
                offered = False
        elif kind == "DUTY":
            person = next(item for item in built.employees if item["id"] == pid)
            if not solver.has_no_clock(person):
                broken.add("MODO_HORARIO")
                offered = False
        absent_like = kind in ("ABSENCE", "HOLIDAY")
        if absent_like:
            expected = ("ABSENCE" if old.get("kind") == "ABSENCE" else
                        "HOLIDAY" if old.get("kind") == "HOLIDAY" or day in holidays else None)
            if kind != expected:
                broken.add("PRESERVACAO_AUSENCIA_FERIADO")
        elif old.get("kind") == "ABSENCE":
            broken.add("PRESERVACAO_AUSENCIA_FERIADO")
        fixed.append((variable, int(kind == "OFF")))
        fixed.append((built.work[key], int(kind in ("WORK", "DUTY"))))
        for candidate, decision in built.choices[key].items():
            fixed.append((decision, int(kind == "WORK" and candidate == sid)))
    if not offered:
        # Sem variável para o turno, o modelo não consegue representar a grade.
        return False, sorted(broken), True
    if _solve_with(built, fixed, ()):
        return not broken, sorted(broken), False
    return False, sorted(broken | set(_violated(built, fixed))), False


# ------------------------------------------------------------------ leitura de soluções

def _read(built, engine, rules_off=()):
    holidays = solver.closed_holiday_dates(built.policy) - set(built.policy.get("_workbookHistoryDates", ()))
    roster = {}
    people = {item["id"]: item for item in built.employees}
    for key in built.off:
        pid, day = key
        old = built.baseline.get(key, {})
        locked = bool(old.get("locked"))
        selected = next((sid for sid, variable in built.choices[key].items() if engine.value(variable)), None)
        if engine.value(built.work[key]) and (selected or solver.has_no_clock(people[pid])):
            kind = "DUTY" if solver.has_no_clock(people[pid]) else "WORK"
            roster[key] = (kind, selected if kind == "WORK" else None, locked)
        elif engine.value(built.off[key]):
            roster[key] = ("OFF", None, locked)
        else:
            roster[key] = ("ABSENCE" if old.get("kind") == "ABSENCE" else "HOLIDAY", None, locked)
    return roster


def random_solution(built, rng, relaxed=None):
    """Solução do modelo para um objetivo aleatório; opcionalmente sem uma regra."""
    clone = built.model.clone()
    if relaxed:
        never = clone.new_bool_var("never")
        _set_domain(clone, never, 0)
        for index, rule in built.sites.items():
            if rule == relaxed and _relaxable(clone, index):
                clone.proto.constraints[index].enforcement_literal.append(never.index)
    terms = [(variable, rng.randint(-9, 9)) for variable in built.off.values()]
    terms += [(variable, rng.randint(-9, 9)) for options in built.choices.values() for variable in options.values()]
    if relaxed:
        # Empurra a solução para quebrar a regra retirada.
        terms += [(built.work[key], rng.choice((-25, 25))) for key in built.work if rng.random() < .5]
    clone.maximize(sum(weight * clone.get_int_var_from_proto_index(variable.index) for variable, weight in terms))
    engine = _engine(rng.randint(1, 10_000))
    engine.parameters.max_deterministic_time = .4
    engine.parameters.linearization_level = 0
    status = engine.solve(clone)
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return None
    return _read(built, engine)


# ------------------------------------------------------------------ mutações

def _shift_day(day, days):
    return (date.fromisoformat(day) + timedelta(days=days)).isoformat()


def mutate(rng, roster, built, data):
    """Uma alteração dirigida numa solução; devolve (rótulo, grade) ou None."""
    keys = list(roster)
    people = {item["id"]: item for item in built.employees}
    shift_ids = [item["id"] for item in data["shifts"]]
    changed = dict(roster)

    def put(key, kind, sid=None):
        changed[key] = (kind, sid, changed[key][2])

    def working(pid):
        person = people[pid]
        if solver.has_no_clock(person):
            return "DUTY", None
        own = [sid for (who, _), (kind, sid, _) in roster.items() if who == pid and kind == "WORK"]
        pool = own or person["shiftIds"] or shift_ids
        return "WORK", rng.choice(pool)

    operation = rng.choice(("alternar", "alternar", "trocar", "trocar", "turno", "tipo", "sequencia",
                            "domingo", "fixar_padrao", "semana", "duas"))
    key = rng.choice(keys)
    pid, day = key
    kind, sid, _ = roster[key]
    if operation == "alternar":
        if kind == "OFF":
            put(key, *working(pid))
        elif kind in ("WORK", "DUTY"):
            put(key, "OFF")
        else:
            put(key, *rng.choice((("OFF", None), working(pid))))
    elif operation == "trocar":
        others = [(pid, _shift_day(day, delta)) for delta in (-7, -3, -2, -1, 1, 2, 3, 7)]
        others = [item for item in others if item in roster and roster[item][0] != kind]
        if not others:
            return None
        other = rng.choice(others)
        put(key, roster[other][0], roster[other][1])
        put(other, kind, sid)
    elif operation == "turno":
        put(key, "WORK", rng.choice(shift_ids))
    elif operation == "tipo":
        options = [value for value in ("OFF", "ABSENCE", "HOLIDAY", "DUTY") if value != kind]
        put(key, rng.choice(options))
    elif operation == "sequencia":
        length, value = rng.randint(3, 8), rng.choice(("OFF", "WORK"))
        for offset in range(length):
            other = pid, _shift_day(day, offset)
            if other in roster and roster[other][0] not in ("ABSENCE", "HOLIDAY"):
                put(other, *(working(pid) if value == "WORK" else ("OFF", None)))
    elif operation == "domingo":
        sundays = [item for item in keys if item[0] == pid and date.fromisoformat(item[1]).weekday() == 6]
        for item in rng.sample(sundays, min(len(sundays), rng.randint(1, 3))):
            if roster[item][0] not in ("ABSENCE", "HOLIDAY"):
                put(item, *working(pid))
    elif operation == "fixar_padrao":
        weekdays = set(rng.sample(range(7), 2))
        for item in keys:
            if item[0] != pid or roster[item][0] in ("ABSENCE", "HOLIDAY"):
                continue
            put(item, *(("OFF", None) if date.fromisoformat(item[1]).weekday() in weekdays else working(pid)))
    elif operation == "semana":
        start = planning_calendar.planning_week_start(day, data)
        week = [(pid, _shift_day(start, offset)) for offset in range(7)]
        week = [item for item in week if item in roster and roster[item][0] not in ("ABSENCE", "HOLIDAY")]
        if not week:
            return None
        rests = set(rng.sample(week, min(len(week), rng.choice((0, 1, 2, 2, 2, 3)))))
        for item in week:
            put(item, *(("OFF", None) if item in rests else working(pid)))
    else:
        for item in rng.sample(keys, min(len(keys), 2)):
            value = roster[item][0]
            if value == "OFF":
                put(item, *working(item[0]))
            elif value in ("WORK", "DUTY"):
                put(item, "OFF")
    return (operation, changed) if changed != roster else None


def random_roster(rng, built, data):
    shift_ids = [item["id"] for item in data["shifts"]]
    people = {item["id"]: item for item in built.employees}
    holidays = solver.closed_holiday_dates(built.policy)
    roster = {}
    for key in built.off:
        pid, day = key
        old = built.baseline.get(key, {})
        locked = bool(old.get("locked"))
        if old.get("kind") == "ABSENCE":
            roster[key] = ("ABSENCE", None, locked)
        elif old.get("kind") == "HOLIDAY" or day in holidays:
            roster[key] = ("HOLIDAY", None, locked)
        elif locked:
            roster[key] = (old["kind"], old.get("shiftId"), True)
        elif rng.random() < .29:
            roster[key] = ("OFF", None, False)
        elif solver.has_no_clock(people[pid]):
            roster[key] = ("DUTY", None, False)
        else:
            roster[key] = ("WORK", rng.choice(people[pid]["shiftIds"] or shift_ids), False)
    return roster


# ------------------------------------------------------------------ geração das instâncias

def _span(start, end):
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    return [(first + timedelta(days=offset)).isoformat() for offset in range((last - first).days + 1)]


def _timed(sid, start, work, meal=60, second=None):
    """Turno com até dois períodos; `work` é o total trabalhado."""
    first = work if second is None and meal == 0 else work - (second if second is not None else work // 2)
    segments = [{"start": start, "end": start + first, "kind": "WORK"}]
    if meal:
        segments.append({"start": start + first, "end": start + first + meal, "kind": "BREAK"})
    if work > first:
        begin = start + first + meal
        segments.append({"start": begin, "end": begin + work - first, "kind": "WORK"})
    return {"id": sid, "name": sid, "segments": segments}


def _catalog():
    shifts = [
        _timed("d528", 450, 528, 60, second=264), _timed("d480", 480, 480, 60, second=240),
        _timed("d504", 450, 504, 60, second=264), _timed("cedo", 360, 480, 60, second=210),
        _timed("tarde", 720, 480, 60, second=210), _timed("noite", 1000, 440, 60, second=200),
        _timed("madrugada", 1200, 480, 60, second=240), _timed("curto6", 480, 360, 15, second=120),
        _timed("curto4", 480, 240, 0), _timed("corrido6", 480, 360, 0), _timed("bloco", 480, 480, 60, second=150),
        _timed("sempausa", 480, 480, 30, second=240), _timed("pausalonga", 420, 480, 180, second=240),
        _timed("dez", 420, 570, 60, second=285), _timed("longo42", 420, 540, 180, second=270),
    ]
    return shifts


def _horizon(rng):
    """Calendário: semanas soltas, mês civil, folha 21-20 ou a virada de dezembro."""
    kind = rng.choices(("semanas", "mes", "folha", "virada"), (74, 16, 5, 5))[0]
    data = {}
    if kind == "semanas":
        sunday = rng.random() < .45
        base = date.fromisoformat(rng.choices(("2026-11-02", "2026-11-30", "2026-12-07", "2026-12-14",
                                               "2026-12-21", "2026-12-28", "2027-04-26", "2027-12-13"),
                                              (10, 14, 18, 18, 14, 12, 6, 4))[0])
        base += timedelta(days=rng.choice((0, 0, 7)))
        if sunday:
            base -= timedelta(days=1)
            data["planningWeekStartsOn"] = "SUNDAY"
        weeks = rng.choices((1, 2, 3, 4), (30, 40, 20, 10))[0]
        data.update(startDate=base.isoformat(), endDate=(base + timedelta(days=7 * weeks - 1)).isoformat())
    elif kind == "mes":
        year, month = rng.choice(((2026, 11), (2026, 12), (2027, 1), (2027, 2)))
        data.update(startDate=date(year, month, 1).isoformat(),
                    endDate=date(year, month, calendar.monthrange(year, month)[1]).isoformat())
        if rng.random() < .5:
            data["planningWeekStartsOn"] = "SUNDAY"
    elif kind == "folha":
        year, month = rng.choice(((2026, 11), (2026, 12), (2027, 1)))
        following = date(year + (month == 12), month % 12 + 1, 20)
        data.update(startDate=date(year, month, 21).isoformat(), endDate=following.isoformat(),
                    periodMode="PAYROLL_21_20", planningWeekStartsOn="SUNDAY")
    else:
        data.update(startDate="2026-12-01", endDate="2026-12-31", planningWeekStartsOn="SUNDAY")
    return kind, data


def _calendar(rng, data, policy):
    dates = _span(data["startDate"], data["endDate"])
    for day in dates:
        if day[5:] in ("12-25", "01-01", "05-01") and rng.random() < .85:
            policy["holidayDates"].append(day)
            policy["closedDates"].append(day)
            policy.setdefault("paidHolidayDates", []).append(day)
    others = [day for day in dates if day not in policy["holidayDates"]]
    if rng.random() < .3:
        day = rng.choice(others)
        policy["holidayDates"].append(day)
        if rng.random() < .5:
            policy["authorizedHolidayDates"].append(day)
    if rng.random() < .15:
        day = rng.choice([item for item in others if item not in policy["holidayDates"]])
        policy["holidayDates"].append(day)
        policy["closedDates"].append(day)
    if rng.random() < .07:
        day = rng.choice(dates)
        if day not in policy["closedDates"]:
            policy["closedDates"].append(day)


def _records(rng, person, days, shift_id, absent_rate):
    records, offset = [], rng.randrange(7)
    for index, day in enumerate(days):
        rest = (index + offset) % 7 in (0, 1)
        if rng.random() < .04:
            rest = not rest
        record = {"employeeId": person["id"], "date": day, "kind": "OFF" if rest else "WORK"}
        if not rest:
            if person.get("scheduleMode") in ("UNTIMED", "MISSING"):
                record["kind"] = "DUTY"
            else:
                record["shiftId"] = shift_id if rng.random() < .97 else rng.choice(("madrugada", "tarde", "cedo"))
        if rng.random() < absent_rate:
            record = {"employeeId": person["id"], "date": day, "kind": "ABSENCE"}
        records.append(record)
    return records


def _person(rng, index, data, shifts):
    pid = f"p{index}"
    weekly = data["defaultWeeklyHours"] if rng.random() < .8 else rng.choice((40, 42, 44))
    person = {"id": pid, "registration": f"00{index}", "name": f"Pessoa {index}",
              "sector": rng.choice(("Loja", "Loja", "Deposito")), "role": rng.choice(("Caixa", "Caixa", "Repositor")),
              "weeklyHours": weekly, "scheduleMode": "TIMED", "activeFrom": "2025-01-01",
              "offMode": "VARIABLE", "fixedOffDays": [],
              "offPattern": rng.choices(("ANY", "CONSECUTIVE", "PREFER_CONSECUTIVE"), (76, 12, 12))[0],
              "maxConsecutiveSundays": rng.choice((1, 2)), "preferredOffDays": [], "historyKnown": True}
    if rng.random() < .5:
        person["sundayRestRule"] = rng.choice(("PROTECTIVE", "COMMERCE", "UNREVIEWED"))
    if rng.random() < .4:
        person["sex"] = rng.choice(("M", "F"))
    if rng.random() < .1:
        person["allowTwoConsecutiveSundays"] = True
    mode = rng.random()
    if mode < .12:
        person["offMode"], person["fixedOffDays"] = "MIXED", [rng.randrange(7)]
    elif mode < .2:
        person["offMode"] = "FIXED"
        person["fixedOffDays"] = sorted(rng.choice(([5, 6], [0, 6], rng.sample(range(7), 2))))
    if rng.random() < .16:
        person.update(scheduleMode=rng.choice(("UNTIMED", "MISSING")), shiftIds=[])
        return person, None
    standard = {40: "d480", 42: "d504", 44: "d528"}[weekly]
    extra = rng.random()
    if extra < .12:
        # Jornada parcial preparada como o aplicativo envia: relógio fixo e duração confirmada.
        clock = rng.choice(("curto4", "curto6"))
        person.update(shiftIds=[clock], fixedImportedShiftId=clock,
                      simulationDailyMinutes=240 if clock == "curto4" else 360)
        return person, clock
    # A carga vigente muda na transição; o cadastro costuma trazer os relógios das duas fases.
    ids = [standard, *(item for item in ("d504", "d480") if item != standard and rng.random() < .75)]
    for candidate in ("cedo", "tarde", "noite", "d528", "longo42", "pausalonga", "dez", "sempausa"):
        if rng.random() < .06 and candidate not in ids:
            ids.append(candidate)
    person["shiftIds"] = ids
    return person, standard


def _manual(rng, person, data, shifts):
    """Seleção manual de horário num intervalo do período."""
    if person.get("scheduleMode") != "TIMED" or person.get("fixedImportedShiftId") or rng.random() >= .07:
        return
    dates = [day for day in _span(data["startDate"], data["endDate"])
             if person["activeFrom"] <= day <= person.get("activeUntil", "2099-12-31")]
    if not dates:
        return
    first = rng.randrange(len(dates))
    chosen = dates[first:first + rng.randint(1, 5)]
    sid = rng.choice(("cedo", "tarde"))
    work = [part for part in next(item for item in shifts if item["id"] == sid)["segments"] if part["kind"] == "WORK"]
    clock = lambda minute: f"{minute // 60 % 24:02d}:{minute % 60:02d}"
    person["manualShiftOverrides"] = [{
        "catalogCode": None, "shiftId": sid, "effectiveFrom": chosen[0], "effectiveUntil": chosen[-1],
        "markings": [clock(work[0]["start"]), clock(work[0]["end"]), clock(work[1]["start"]), clock(work[1]["end"])]}]
    person["manualShiftByDate"] = {day: sid for day in chosen}


def _complete_grid(rng, data, person, standard, live, holidays):
    """"Só horários" exige a grade salva de todos os dias ativos."""
    recorded = {item["date"] for item in data["assignments"] if item["employeeId"] == person["id"]}
    offset = rng.randrange(7)
    for index, day in enumerate(live):
        if day in recorded:
            continue
        record = {"employeeId": person["id"], "date": day, "kind": "OFF"}
        if day in holidays:
            record["kind"] = "HOLIDAY"
        elif day not in data["policy"]["closedDates"] and (index + offset) % 7 > 1:
            if person["scheduleMode"] != "TIMED":
                record["kind"] = "DUTY"
            else:
                record.update(kind="WORK", shiftId=person.get("manualShiftByDate", {}).get(day, standard))
        data["assignments"].append(record)


def instance(seed):
    rng = random.Random(seed)
    kind, data = _horizon(rng)
    default = rng.choices((40, 42, 44), (20, 55, 25))[0]
    # A preparação do aplicativo sempre envia restRulesVersion 3, simulation e limite de 5 dias seguidos;
    # as outras formas ficam em minoria, só para exercitar as regras que dependem delas.
    simulation = rng.random() < .8
    policy = {"source": "Referência sintética", "validFrom": "2026-01-01", "validUntil": "2028-12-31",
              "reviewed": True, "reviewedBy": "Teste", "weeklyLimit": rng.choices((44, default), (85, 15))[0],
              "dailyLimitMinutes": rng.choices((600, 528, 504, 480), (70, 18, 8, 4))[0],
              "compensationAuthorized": rng.random() < .9, "minInterShiftMinutes": 660,
              "minWeeklyRestMinutes": rng.choice((2100, 2100, 2100, 2400)), "minMealMinutes": 60,
              "maxConsecutiveWorkDays": rng.choices((5, 6), (90, 10))[0], "closedDates": [], "holidayDates": [],
              "authorizedHolidayDates": [], "holidayRestAllowed": rng.random() < .2, "nightWorkReviewed": False}
    data.update(schemaVersion=1, branchCode="05", branchName="Filial sintética", defaultWeeklyHours=default,
                timeZone="America/Sao_Paulo", policy=policy, storeClosingMinutes=rng.choice((1200, 1320, 1440)),
                demands=[], assignments=[])
    version = rng.choices((3, 2, 1), (88, 8, 4))[0]
    data["restRulesVersion"] = version
    mode = rng.choices((None, "DAYS_AND_HOURS", "REST_ONLY", "HOURS_ONLY"), (68, 8, 14, 10))[0]
    if mode:
        data["generationMode"] = mode
    if simulation:
        data["simulation"] = True
        policy["allowShortMealSimulation"] = rng.random() < .5
    if rng.random() < .12:
        data["branchCode"] = "02"
    if rng.random() < .08:
        policy["planningProfile"] = "FIXED_WEEKEND_ENTRY_ONLY"
    if kind == "virada" and rng.random() < .7:
        policy["allowSingleRestDec2026Transition"] = True
    if not policy["holidayRestAllowed"] and rng.random() < .1:
        policy["normativeProfile"] = "SINDECOMU_SUPERMARKETS_2026_2027"
    _calendar(rng, data, policy)
    # Como applyBranchRestCalendar: filial que fecha aos domingos os leva em closedDates.
    if data["branchCode"] == "02" and version >= 3:
        span = _span(_shift_day(data["startDate"], -1), _shift_day(data["endDate"], 1))
        sundays = {day for day in span if date.fromisoformat(day).weekday() == 6}
        policy["closedDates"] = sorted(sundays.union(policy["closedDates"]))
    shifts = _catalog()
    data["shifts"] = shifts
    count = rng.choices((1, 2, 3, 4), (35, 30, 20, 15))[0]
    if kind in ("mes", "folha", "virada"):
        count = min(count, 2)
    start, end = data["startDate"], data["endDate"]
    dates = _span(start, end)
    history_days = _span(_shift_day(start, -21), _shift_day(start, -1))
    data["employees"] = []
    for index in range(count):
        person, standard = _person(rng, index, data, shifts)
        hired = rng.random()
        if hired < .07:
            person["activeFrom"] = rng.choice(dates)
        elif hired < .12:
            person["activeUntil"] = rng.choice(dates)
        past = [day for day in history_days if day >= person["activeFrom"]]
        absent = .25 if rng.random() < .08 else 0
        person["history"] = _records(rng, person, past, standard, absent) if rng.random() < .8 else []
        if not person["history"]:
            person["historyKnown"] = False
        if rng.random() < .1:
            following = _span(_shift_day(end, 1), _shift_day(end, rng.randint(1, 8)))
            following = [day for day in following if not person.get("activeUntil") or day <= person["activeUntil"]]
            person["planningFuture"] = _records(rng, person, following, standard, 0)
        if rng.random() < .12:
            person["planningHistory"] = [dict(item, locked=True) for item in person["history"][-7:]]
        _manual(rng, person, data, shifts)
        data["employees"].append(person)
        live = [day for day in dates if person["activeFrom"] <= day <= person.get("activeUntil", "2099-12-31")]
        closed_holidays = solver.closed_holiday_dates(policy)
        taken = set()
        if live and rng.random() < .4:
            first = rng.randrange(len(live))
            length = rng.choice((1, 1, 2, 3, 5, 7, 12))
            for day in live[first:first + length]:
                taken.add(day)
                data["assignments"].append({"employeeId": person["id"], "date": day, "kind": "ABSENCE"})
        for day in live:
            if day in closed_holidays and day not in taken and rng.random() < .2:
                taken.add(day)
                data["assignments"].append({"employeeId": person["id"], "date": day, "kind": "HOLIDAY",
                                            "holidayRestApproved": True})
        if live and rng.random() < .1:
            for day in rng.sample(live, min(len(live), rng.randint(1, 3))):
                if day in taken or day in policy["closedDates"]:
                    continue
                choice = rng.random()
                record = {"employeeId": person["id"], "date": day, "kind": "OFF", "locked": True}
                if choice < .5:
                    if person["scheduleMode"] != "TIMED":
                        record["kind"] = "DUTY"
                    else:
                        record.update(kind="WORK", shiftId=rng.choice(person["shiftIds"]))
                        if day in person.get("manualShiftByDate", {}):
                            record["shiftId"] = person["manualShiftByDate"][day]
                data["assignments"].append(record)
        if mode == "HOURS_ONLY":
            _complete_grid(rng, data, person, standard, live, closed_holidays)
    if default == 42 and rng.random() < .35:
        data["mixed42Sectors"] = ["Loja"]
        for person in data["employees"]:
            if (person["sector"] == "Loja" and person.get("shiftIds") and not person.get("fixedImportedShiftId")
                    and rng.random() < .7 and "longo42" not in person["shiftIds"]):
                person["shiftIds"] = [*person["shiftIds"], "longo42", *([] if "d480" in person["shiftIds"] else ["d480"])]
    if rng.random() < .16:
        number = 0
        for day in rng.sample(dates, min(len(dates), rng.randint(1, 4))):
            sector = rng.choice(sorted({person["sector"] for person in data["employees"]}))
            begin = rng.choice((480, 600, 840))
            demand = {"id": f"c{number}", "date": day, "sector": sector, "start": begin,
                      "end": begin + rng.choice((60, 180)), "minimum": rng.choice((1, 1, 1, 2)) if count > 1 else 1}
            if rng.random() < .3:
                demand["role"] = rng.choice(("Caixa", "Repositor"))
            if rng.random() < .15:
                demand["estimated"] = True
            data["demands"].append(demand)
            number += 1
    # Como applyFixedWeekendProfile: o aplicativo envia o fim de semana fixo já no cadastro.
    if policy.get("planningProfile") == "FIXED_WEEKEND_ENTRY_ONLY":
        for person in data["employees"]:
            person.update(offMode="FIXED", fixedOffDays=[5, 6],
                          fixedRestSlots=[{"enabled": True, "weekday": weekday} for weekday in (5, 6)])
    if mode == "HOURS_ONLY" and (policy.get("planningProfile") or not any(
            item["kind"] in ("WORK", "DUTY", "OFF") for item in data["assignments"])):
        # Só entrada depende de horários que a preparação deriva (mesma saída e intervalo), e
        # sem nenhum dia salvo o serviço só confere referências, sem chamar o processador.
        data["generationMode"] = "DAYS_AND_HOURS"
    if data["branchCode"] == "02" and version >= 3:
        data["demands"] = [item for item in data["demands"]
                           if not (item.get("estimated") and item["date"] in policy["closedDates"])]
    return data


# ------------------------------------------------------------------ execução

def _encode(roster):
    return [[pid, day, kind, sid, locked] for (pid, day), (kind, sid, locked) in roster.items()]


def _decode(assignments):
    return {(item["employeeId"], item["date"]): (item["kind"], item.get("shiftId"), bool(item.get("locked")))
            for item in assignments}


@contextmanager
def _reproducible(seconds):
    """Busca completa do processador com um só trabalhador e limite determinístico: mesma semente, mesma grade."""
    search, limit = cp_model.CpSolver.solve, runtime_settings.MAX_SECONDS

    def single_worker(engine, *args, **kwargs):
        engine.parameters.num_workers = 1
        engine.parameters.max_deterministic_time = min(engine.parameters.max_deterministic_time, seconds / 3)
        return search(engine, *args, **kwargs)

    cp_model.CpSolver.solve, runtime_settings.MAX_SECONDS = single_worker, seconds * 10
    try:
        yield
    finally:
        cp_model.CpSolver.solve, runtime_settings.MAX_SECONDS = search, limit


def run_seed(seed, real_solve_seconds=3.0, mutations=10, solutions=2):
    data = instance(seed)
    rng = random.Random(seed * 7919 + 17)
    built, early = capture(data)
    record = {"seed": seed, "input": data, "rosters": []}
    if built is None:
        record["precheck"] = early["status"]
        return record

    def add(source, roster, verdict=None):
        accepted, rules, partial = verdict or oracle(built, data, roster)
        record["rosters"].append({"source": source, "accepted": accepted, "rules": rules, "partial": partial,
                                  "assignments": _encode(roster)})
        return accepted

    bases = []
    if real_solve_seconds:
        with _reproducible(real_solve_seconds):
            response = solver.solve(json.loads(json.dumps(data)))
        record["status"] = response["status"]
        if response["status"] in ("OPTIMAL", "FEASIBLE"):
            roster = _decode(response["assignments"])
            assert set(roster) == set(built.off), "resposta incompleta"
            add("processador", roster)
            bases.append(roster)
    for _ in range(solutions):
        roster = random_solution(built, rng)
        if roster is None:
            break
        add("modelo", roster)
        bases.append(roster)
    record["feasible"] = bool(bases)
    for base in bases:
        for _ in range(mutations):
            found = mutate(rng, base, built, data)
            if found:
                add("mutacao:" + found[0], found[1])
    if built.off:
        for rule in sorted(set(built.sites.values()) - AUXILIARY):
            roster = random_solution(built, rng, relaxed=rule)
            if roster is not None:
                add("sem:" + rule, roster)
        for _ in range(3):
            add("aleatoria", random_roster(rng, built, data))
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--start", type=int, default=0)
    parser.add_argument("--count", type=int, default=100)
    parser.add_argument("--real-solve-seconds", type=float, default=3.0)
    parser.add_argument("--mutations", type=int, default=10)
    parser.add_argument("--solutions", type=int, default=2)
    arguments = parser.parse_args()
    for seed in range(arguments.start, arguments.start + arguments.count):
        try:
            record = run_seed(seed, arguments.real_solve_seconds, arguments.mutations, arguments.solutions)
        except solver.ModelInputError as error:
            record = {"seed": seed, "modelInputError": error.fields}
        print(json.dumps(record, ensure_ascii=False, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
