// Package dnsd : le résolveur local de l'agent, sur une adresse de bouclage, qui ne traite QUE les extensions de la
// configuration signée (CLI-06, CLI-14, INV-02). Tout autre nom reçoit REFUSED sans qu'aucun paquet ne parte.
//
// Le format DNS est lu à la main (bibliothèque standard seulement) : la requête n'est jamais ré-encodée, les octets
// du client sont transmis tels quels au point de résolution, ce qui évite toute divergence d'analyse.
package dnsd

import (
	"errors"
	"strings"
)

// Codes de réponse DNS.
const (
	RcodeOK       = 0
	RcodeFormErr  = 1
	RcodeServFail = 2
	RcodeNotImp   = 4
	RcodeRefused  = 5
)

// Question est l'unique question d'une requête.
type Question struct {
	Nom    string // minuscules, sans point final ; "" pour la racine
	Type   uint16
	Classe uint16
	fin    int // décalage de la fin de la section question
}

var errForme = errors.New("requête mal formée")

// Analyser lit l'en-tête et la question d'une requête. Elle refuse : une réponse (QR=1), un nombre de questions
// différent de 1, des réponses ou autorités dans une requête, une compression dans la question.
func Analyser(m []byte) (Question, error) {
	var q Question
	if len(m) < 12 || len(m) > 65535 {
		return q, errForme
	}
	if m[2]&0x80 != 0 {
		return q, errForme
	}
	qd, an, ns := int(m[4])<<8|int(m[5]), int(m[6])<<8|int(m[7]), int(m[8])<<8|int(m[9])
	if qd != 1 || an != 0 || ns != 0 {
		return q, errForme
	}
	i := 12
	var etiquettes []string
	total := 0
	for {
		if i >= len(m) {
			return q, errForme
		}
		n := int(m[i])
		i++
		if n == 0 {
			break
		}
		if n&0xC0 != 0 || n > 63 || i+n > len(m) {
			return q, errForme
		}
		total += n + 1
		if total > 253 {
			return q, errForme
		}
		etiquettes = append(etiquettes, strings.ToLower(string(m[i:i+n])))
		i += n
	}
	if i+4 > len(m) {
		return q, errForme
	}
	q.Nom = strings.Join(etiquettes, ".")
	q.Type = uint16(m[i])<<8 | uint16(m[i+1])
	q.Classe = uint16(m[i+2])<<8 | uint16(m[i+3])
	q.fin = i + 4
	return q, nil
}

// Extension rend la dernière étiquette du nom.
func (q Question) Extension() string {
	if q.Nom == "" {
		return ""
	}
	return q.Nom[strings.LastIndexByte(q.Nom, '.')+1:]
}

// reponseCode fabrique une réponse sans enregistrement : identifiant, opcode et RD du client, question recopiée.
func reponseCode(req []byte, rcode int, avecQuestion int) []byte {
	if len(req) < 12 {
		return nil
	}
	r := make([]byte, 12, 12+max(0, avecQuestion-12))
	r[0], r[1] = req[0], req[1]
	r[2] = 0x80 | (req[2] & 0x78) | (req[2] & 0x01) // QR, opcode, RD
	r[3] = byte(rcode & 0x0F)
	if avecQuestion > 12 {
		r[5] = 1
		r = append(r, req[12:avecQuestion]...)
	}
	return r
}

// tailleUDP rend la taille de réponse permise par le client : 512 octets, ou la taille annoncée par EDNS0.
func tailleUDP(req []byte, q Question) int {
	ar := int(req[10])<<8 | int(req[11])
	i := q.fin
	for k := 0; k < ar && i < len(req); k++ {
		if req[i] != 0 { // seul le nom racine d'un enregistrement OPT est cherché
			return 512
		}
		if i+11 > len(req) {
			return 512
		}
		typ := int(req[i+1])<<8 | int(req[i+2])
		if typ == 41 {
			t := int(req[i+3])<<8 | int(req[i+4])
			return min(max(t, 512), 1232)
		}
		rdlen := int(req[i+9])<<8 | int(req[i+10])
		i += 11 + rdlen
	}
	return 512
}

// tronquer fabrique la réponse tronquée (TC) : le client réessaie en TCP.
func tronquer(rep []byte, req []byte, q Question) []byte {
	r := reponseCode(req, int(rep[3]&0x0F), q.fin)
	r[2] |= 0x02
	return r
}
