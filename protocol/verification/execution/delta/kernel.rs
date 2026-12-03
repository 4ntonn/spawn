// Bounded port of the ProximityPrize W6 certificate verifier; see upstream/NOTICE.md.
pub const MAX_SIGNATURES: usize = 13;
pub const MAX_INPUT: usize = 1 + 8 * MAX_SIGNATURES;

#[derive(Clone, Copy, Default, PartialEq)]
struct Signature {
    roots: u16,
    missed: u16,
}

fn triple_mask(bytes: &[u8], limit: u8) -> Option<u16> {
    let mut mask = 0;
    for &coordinate in bytes {
        if coordinate >= limit || mask & (1 << coordinate) != 0 {
            return None;
        }
        mask |= 1 << coordinate;
    }
    Some(mask)
}

fn pair_score(a: Signature, b: Signature) -> u32 {
    (a.roots & b.roots).count_ones() + (a.missed & b.missed).count_ones()
}

fn balanced(a: Signature, b: Signature, c: Signature) -> bool {
    (a.missed | b.missed | c.missed).count_ones() <= 5 + (a.roots & b.roots & c.roots).count_ones()
}

fn balanced_triple_valid(a: Signature, b: Signature, c: Signature) -> bool {
    let roots = a.roots & b.roots;
    let missed = a.missed | b.missed;
    roots == (a.roots & c.roots) && roots == (b.roots & c.roots)
        && missed == (a.missed | c.missed) && missed == (b.missed | c.missed)
        && (3..=4).contains(&pair_score(a, b))
}

fn certificate_valid(sigs: &[Signature]) -> bool {
    for (i, &a) in sigs.iter().enumerate() {
        if sigs.iter().filter(|s| s.roots == a.roots).count() > 3 {
            return false;
        }
        for (j, &b) in sigs.iter().enumerate().skip(i + 1) {
            if a == b || pair_score(a, b) > 4 {
                return false;
            }
            for &c in &sigs[j + 1..] {
                if balanced(a, b, c) && !balanced_triple_valid(a, b, c) {
                    return false;
                }
            }
        }
    }
    // A pair shared by two balanced triples forces closure and six full pairs.
    for (i, &a) in sigs.iter().enumerate() {
        for (j, &b) in sigs.iter().enumerate().skip(i + 1) {
            for (k, &c) in sigs.iter().enumerate() {
                if k == i || k == j || !balanced(a, b, c) {
                    continue;
                }
                for (l, &d) in sigs.iter().enumerate().skip(k + 1) {
                    if l == i || l == j || !balanced(a, b, d) {
                        continue;
                    }
                    if !balanced(a, c, d) || !balanced(b, c, d)
                        || [(a,b), (a,c), (a,d), (b,c), (b,d), (c,d)]
                            .iter().any(|&(p,q)| pair_score(p, q) != 4) {
                        return false;
                    }
                }
            }
        }
    }
    true
}

pub fn accepts(input: &[u8]) -> bool {
    let Some((&n, body)) = input.split_first() else { return false };
    let n = usize::from(n);
    if !(1..=MAX_SIGNATURES).contains(&n) || body.len() != n * 8 {
        return false;
    }
    let mut sigs = [Signature::default(); MAX_SIGNATURES];
    for (record, sig) in body.chunks_exact(8).zip(&mut sigs) {
        if record[0] != 3 || record[4] != 3 {
            return false;
        }
        let Some(roots) = triple_mask(&record[1..4], 7) else { return false };
        let Some(missed) = triple_mask(&record[5..8], 9) else { return false };
        *sig = Signature { roots, missed };
    }
    certificate_valid(&sigs[..n])
}
