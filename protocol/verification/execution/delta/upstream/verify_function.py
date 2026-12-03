import itertools

def verify(sigs):
    # Certificate checks must survive python -O and PYTHONOPTIMIZE.
    def require(condition, detail):
        if not condition:
            raise AssertionError(detail)

    n = len(sigs)
    for t, e in sigs:
        require(len(t) == len(set(t)) == 3, "root set must have three distinct coordinates")
        require(len(e) == len(set(e)) == 3, "missed set must have three distinct coordinates")
        require(set(t) <= set(range(7)), "root coordinate outside source")
        require(set(e) <= set(range(9)), "missed coordinate outside complement")
    fs = [(frozenset(t), frozenset(e)) for t, e in sigs]
    require(len(set(fs)) == n, "duplicate signatures")
    for i, j in itertools.combinations(range(n), 2):
        require(len(fs[i][0] & fs[j][0]) + len(fs[i][1] & fs[j][1]) <= 4,
                "pair intersection cap exceeded")
    from collections import Counter
    fib = Counter(t for t, _ in fs)
    require(all(v <= 3 for v in fib.values()), "root fiber cap exceeded")

    def balanced(i, j, k):
        return len(fs[i][1] | fs[j][1] | fs[k][1]) <= 5 + \
            len(fs[i][0] & fs[j][0] & fs[k][0])

    nbal, wit = 0, Counter()
    for i, j, k in itertools.combinations(range(n), 3):
        if balanced(i, j, k):
            nbal += 1
            wit[(i, j)] += 1
            wit[(i, k)] += 1
            wit[(j, k)] += 1
            # EQ check
            tij = fs[i][0] & fs[j][0]
            tik = fs[i][0] & fs[k][0]
            tjk = fs[j][0] & fs[k][0]
            require(tij == tik == tjk, (i, j, k))
            uij = fs[i][1] | fs[j][1]
            uik = fs[i][1] | fs[k][1]
            ujk = fs[j][1] | fs[k][1]
            require(uij == uik == ujk, (i, j, k))
            s = len(tij) + len(fs[i][1] & fs[j][1])
            require(s in (3, 4), (i, j, k, s))
    maxw = max(wit.values()) if wit else 0
    # closure check
    for i, j in itertools.combinations(range(n), 2):
        others = [c for c in range(n) if c not in (i, j)]
        for k, l in itertools.combinations(others, 2):
            if balanced(i, j, k) and balanced(i, j, l):
                require(balanced(i, k, l) and balanced(j, k, l), (i, j, k, l))
                for a, b in itertools.combinations((i, j, k, l), 2):
                    aa, bb = min(a, b), max(a, b)
                    require(len(fs[aa][0] & fs[bb][0]) +
                            len(fs[aa][1] & fs[bb][1]) == 4, (aa, bb))
    print(f"  VERIFY OK: balanced={nbal} max_witnesses={maxw}")


