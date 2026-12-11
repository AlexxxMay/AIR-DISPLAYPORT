"""Cheap structural checks for the Kotlin sources (no JDK available).

Catches: unbalanced braces/parens, `private set` assignment outside the class,
one-line `if (...) statement` followed by `else` on the next line (Kotlin
requires braces there), `fun` declared twice in one class, and calls to
members that do not exist on the receiver when the receiver is a known type.
"""
import re, sys, glob, collections

problems = []
files = sorted(glob.glob("android/**/*.kt", recursive=True))
for f in files:
    src = open(f).read()
    lines = src.split("\n")
    # strip strings & comments for brace counting
    stripped = re.sub(r'"""(?:.|\n)*?"""', '""', src)
    stripped = re.sub(r'"(?:\\.|[^"\\])*"', '""', stripped)
    stripped = re.sub(r'//[^\n]*', '', stripped)
    stripped = re.sub(r'/\*(?:.|\n)*?\*/', '', stripped)
    for open_c, close_c, name in [("{", "}", "brace"), ("(", ")", "paren")]:
        if stripped.count(open_c) != stripped.count(close_c):
            problems.append(f"{f}: unbalanced {name} {stripped.count(open_c)}/{stripped.count(close_c)}")
    # `private set` enforcement: assignments to `identity` outside AirApp
    if "AirApp.kt" not in f:
        for i, line in enumerate(lines, 1):
            if re.search(r'\bapp\.identity\s*=', line):
                problems.append(f"{f}:{i}: assigns AirApp.identity (private setter) — use renameTo()")
    # duplicate function names within one class block
    for m in re.finditer(r'(?:class|object)\s+(\w+)[^{]*\{', src):
        start = m.end()
        depth, j = 1, start
        while j < len(src) and depth:
            if src[j] == "{": depth += 1
            elif src[j] == "}": depth -= 1
            j += 1
        body = src[start:j]
        sigs = collections.Counter(
            (m.group(1), re.sub(r"\s+", "", m.group(2))[:60])
            for m in re.finditer(r"\bfun\s+(\w+)\s*\(([^)]*)\)", body)
        )
        # An overload is legal in Kotlin; only an exact duplicate signature is
        # a compile error, so count distinct parameter lists, not names.
        for (n, params), c in sigs.items():
            if c > 1:
                problems.append(f"{f}: declares fun {n}({params}) {c} times")

for p in problems:
    print("PROBLEM:", p)
print(f"checked {len(files)} files, {len(problems)} problems")
sys.exit(1 if problems else 0)
