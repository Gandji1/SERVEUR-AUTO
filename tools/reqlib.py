"""Lecture des exigences du TDR : identifiants définis et tests qui les citent."""
import re, collections
PREFIXES = 'INV|INF|CLU|DAT|DNS|PKI|APP|ADM|API|CLI|SEC|BAK|OBS|PRF|JUR|ENG|SVC|FIN|CNT|AUT|EXP'

def expand(texte):
    s = set()
    for p, a, _, b in re.findall(rf'\b({PREFIXES})-(\d\d) à (?:({PREFIXES})-)?(\d\d)\b', texte):
        s |= {f'{p}-{i:02d}' for i in range(int(a), int(b) + 1)}
    return s | set(re.findall(rf'\b(?:{PREFIXES})-\d\d\b', texte))

def parse(md):
    defs = {}
    for l in md.splitlines():
        m = (re.match(rf'^\|\s*(?:\*\*)?((?:{PREFIXES})-\d\d)\b([^|]*\|.*)', l)
             or re.match(rf'^(?:- )?`((?:{PREFIXES})-\d\d)` —(.*)', l))
        if m:
            defs[m.group(1)] = m.group(2).strip(' |')
    cov = collections.defaultdict(set)
    for l in md.splitlines():
        m = re.match(r'^\| (TST-\d\d) \| .*\| (.*?) \|$', l)
        if m:
            for i in expand(m.group(2)):
                cov[i].add(m.group(1))
    return defs, cov
