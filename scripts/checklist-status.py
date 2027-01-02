"""Print the latest shared handoff and compare the two project checklists."""

import argparse
import re
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ITEM = r"P[0-9]+-[0-9]+"
PLAN_ROW = re.compile(rf"^- \[(?P<mark>[ xX])\]\s+\*\*(?P<item>{ITEM})\*\*\s+(?P<text>.+)$")
STATUS_ROW = re.compile(rf"^\|\s*(?P<item>{ITEM})\s*\|\s*(?P<mark>[^|]+?)\s*\|\s*(?P<text>.+?)\s*\|$")


def checklist(path, pattern):
    rows = {}
    with path.open(encoding="utf-8") as source:
        for number, line in enumerate(source, 1):
            match = pattern.fullmatch(line.rstrip())
            if not match:
                continue
            item = match["item"]
            if item in rows:
                raise ValueError(f"{path.name}:{number}에 {item}가 중복됩니다.")
            rows[item] = match["mark"], match["text"]
    if not rows:
        raise ValueError(f"{path.name}에서 체크리스트를 찾을 수 없습니다.")
    return rows


def latest_handoff(path):
    lines = []
    with path.open(encoding="utf-8") as source:
        for line in source:
            if line.startswith("## "):
                if lines:
                    break
                lines.append(line[3:].strip())
            elif lines:
                lines.append(line.rstrip())
    if not any(lines[1:]):
        raise ValueError(f"{path.name}의 첫 인계가 비어 있습니다.")
    return "\n".join(lines).rstrip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("item", nargs="?", help="예: P3-04")
    item = parser.parse_args().item
    plan = checklist(ROOT / "PROJECT_PLAN.md", PLAN_ROW)
    status = checklist(ROOT / "docs/CHECKLIST_STATUS.md", STATUS_ROW)
    differences = sorted(plan.keys() ^ status.keys())
    if differences:
        raise ValueError("두 문서의 항목 ID가 다릅니다: " + ", ".join(differences))
    plan_done = {key for key, (mark, _) in plan.items() if mark.lower() == "x"}
    status_done = {key for key, (mark, _) in status.items() if mark.split("/")[0].strip() == "완료"}
    conflicts = sorted(plan_done ^ status_done)
    if conflicts:
        raise ValueError("완료 표시가 다릅니다: " + ", ".join(conflicts))
    if item and item not in plan:
        raise ValueError(f"체크리스트에 {item} 항목이 없습니다.")

    handoff = latest_handoff(ROOT / "docs/RESUME.md")
    print(f"체크리스트 {len(plan_done)}/{len(plan)} 완료")
    if item:
        print(f"{item} 계획 · {plan[item][1]}\n{item} 상태 · {status[item][0]} | {status[item][1]}")
    print(f"\n{handoff}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
