#!/bin/bash
# 生成 LaTeX 报告：表和正文（从模板填数）→ 图 → XeLaTeX 编译两遍 → 检查。
# 用法：docs/dispatch/report-tex/build.sh        （在哪个目录执行都可以）
set -e
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
export PATH=/Library/TeX/texbin:$PATH
cd "$root"
npm run -s exp:report -- --tex docs/dispatch/report-tex | grep -E 'LaTeX|写出'
python3 experiments/report/figures.py | tail -n 2
cd "$here"
xelatex -interaction=nonstopmode report.tex > build.log 2>&1 || true
xelatex -interaction=nonstopmode report.tex > build.log 2>&1 || true
echo "[build] $(grep 'Output written' report.log)"
echo "[build] 错误 $(grep -c '^!' report.log)，Overfull $(grep -c 'Overfull' report.log)，字体警告 $(grep -c 'Font Warning' report.log)，未定义的引用 $(grep -c 'Warning: Reference' report.log)，待补 $(cat report.tex sections/0[789]*.tex sections/10*.tex 2>/dev/null | grep -v '（[表图] #[12]：' | grep -c '待补\|还没有产物\|完成后撰写')"
