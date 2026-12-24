import type { EscalaAssignment } from "../types";

export function assignmentKey(item: EscalaAssignment) {
  return `${item.employeeId}\0${item.date}`;
}
