"""Shapes of the answers the processor returns."""
import time


PROTECTED_COVERAGE_CONFLICT = ("Não foi possível preservar as faixas de cobertura da grade salva com as demais regras. "
                               "Confira a equipe e os horários dessas faixas; nenhuma proteção foi removida.")


def _contract_conflict(started, message):
    response = _response('INFEASIBLE', [], started)
    response['rejectionStage'] = 'INPUT_CHECK'
    response['solverDiagnostics'] = [{'family': 'BLOCKS', 'message': message}]
    return response


def _response(status, assignments, started, message=None):
    messages = {
        "OPTIMAL": "Proposta calculada; objetivos configurados concluídos. Confira a validação independente.",
        "FEASIBLE": "Proposta viável encontrada no prazo; melhor distribuição não comprovada.",
        "INFEASIBLE": "Não existe combinação com os turnos, folgas, bloqueios e cobertura informados. Revise os conflitos.",
        "UNKNOWN": "Prazo encerrado sem proposta. Isso não comprova impossibilidade.",
        "MODEL_INVALID": "O modelo não pôde ser processado. Revise os dados e tente novamente.",
    }
    return {"status": status, "assignments": assignments,
            "message": message or messages.get(status, messages["MODEL_INVALID"]),
            "wallTimeSeconds": round(time.monotonic() - started, 3)}
