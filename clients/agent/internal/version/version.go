// Package version : numéros MAJEUR.MINEUR.CORRECTIF stricts (CLI-11 : refus des versions plus anciennes).
package version

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Courante est la version du binaire ; fixée à la construction (-ldflags "-X .../version.Courante=1.2.3").
var Courante = "1.0.0"

// V est une version numérique à trois composantes.
type V [3]uint32

var ErrFormat = errors.New("version : format MAJEUR.MINEUR.CORRECTIF attendu")

// Parse lit « 1.2.3 » ; rien d'autre n'est accepté (ni préfixe v, ni suffixe, ni zéros de tête superflus).
func Parse(s string) (V, error) {
	var v V
	p := strings.Split(s, ".")
	if len(p) != 3 {
		return v, fmt.Errorf("%w : %q", ErrFormat, s)
	}
	for i, c := range p {
		if c == "" || len(c) > 9 || (len(c) > 1 && c[0] == '0') {
			return v, fmt.Errorf("%w : %q", ErrFormat, s)
		}
		for _, r := range c {
			if r < '0' || r > '9' {
				return v, fmt.Errorf("%w : %q", ErrFormat, s)
			}
		}
		n, err := strconv.ParseUint(c, 10, 32)
		if err != nil {
			return v, fmt.Errorf("%w : %q", ErrFormat, s)
		}
		v[i] = uint32(n)
	}
	return v, nil
}

// Compare rend -1, 0 ou 1.
func (a V) Compare(b V) int {
	for i := range a {
		switch {
		case a[i] < b[i]:
			return -1
		case a[i] > b[i]:
			return 1
		}
	}
	return 0
}

func (a V) String() string { return fmt.Sprintf("%d.%d.%d", a[0], a[1], a[2]) }

// MustCourante lit la version du binaire ; une version de construction invalide est une erreur de construction.
func MustCourante() V {
	v, err := Parse(Courante)
	if err != nil {
		panic(err)
	}
	return v
}
