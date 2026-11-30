<!-- AUTO-GENERATED FROM .1agents/roles/role-distiller — DO NOT EDIT -->
# Role Distiller 投影说明

本工作区由 `.1agents/roles/role-distiller/` 单向投影，仅用于按单执行标杆逆向萃取（Distill）。

- 只读读取指定的冻结 Exemplar 包（`exemplar.json` 与 `artifacts/`），严禁修改或解除只读属性。
- 仅写授权 `trial` 资产区，严禁触碰业务目录、`formal` 快照与 `evals/` 考卷。
- 详细流程与验收标尺见 `.agents/skills/role-distiller/SKILL.md`、`.1agents/roles/role-distiller/ROLE.md`、`QA.md` 与 `checklist.json`。
