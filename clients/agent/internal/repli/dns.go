package repli

import (
	"context"
	"encoding/binary"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"

	"souverainnet/clients/agent/internal/amont"
	"souverainnet/clients/agent/internal/config"
)

// Transport est le transport DNS de l'étape (2) (amont.DoH en production).
type Transport = amont.Transport

// Points443 rend les transports DNS chiffrés vers les points « mondial » dont le port est 443 (CLI-28 étape 2).
// Un point sur un autre port n'est pas un repli de cette étape : il reste employé par l'agent en temps normal.
func Points443(cfg *config.Configuration, client func(p config.Point) *http.Client) []Transport {
	var r []Transport
	for _, p := range cfg.Resolveurs {
		if p.Portee != "mondial" {
			continue
		}
		u, err := url.Parse(p.URL)
		if err != nil || (u.Port() != "" && u.Port() != "443") {
			continue
		}
		r = append(r, amont.DoH{URL: p.URL, Client: client(p)})
	}
	return r
}

// ResoudreVia fabrique la résolution de l'étape (2) : un point après l'autre, première réponse portant une adresse.
func ResoudreVia(points []Transport) func(ctx context.Context, nom string) ([]netip.Addr, error) {
	return func(ctx context.Context, nom string) ([]netip.Addr, error) {
		req, err := requeteA(nom)
		if err != nil {
			return nil, err
		}
		var derniere error = errors.New("aucun point de résolution sur le port 443")
		for _, t := range points {
			rep, err := t.Echanger(ctx, req)
			if err != nil {
				derniere = err
				continue
			}
			ad, err := adressesDe(req, rep)
			if err != nil {
				derniere = err
				continue
			}
			if len(ad) > 0 {
				return ad, nil
			}
			derniere = errors.New("réponse sans adresse")
		}
		return nil, derniere
	}
}

// requeteA construit une requête DNS de type A (identifiant 0 : RFC 8484 §4.1).
func requeteA(nom string) ([]byte, error) {
	b := []byte{0, 0, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0}
	for _, et := range strings.Split(nom, ".") {
		if len(et) == 0 || len(et) > 63 {
			return nil, errors.New("nom invalide")
		}
		b = append(b, byte(len(et)))
		b = append(b, et...)
	}
	return append(b, 0, 0, 1, 0, 1), nil
}

// adressesDe lit les enregistrements A d'une réponse à req (question identique, code NOERROR).
func adressesDe(req, rep []byte) ([]netip.Addr, error) {
	if len(rep) < 12 || rep[2]&0x80 == 0 || rep[3]&0x0F != 0 {
		return nil, errors.New("réponse DNS en erreur")
	}
	i := 12
	for i < len(rep) && rep[i] != 0 { // question
		i += int(rep[i]) + 1
	}
	i += 5
	n := int(binary.BigEndian.Uint16(rep[6:8]))
	var r []netip.Addr
	for k := 0; k < n && i < len(rep); k++ {
		for i < len(rep) && rep[i] != 0 && rep[i]&0xC0 != 0xC0 { // nom
			i += int(rep[i]) + 1
		}
		if i < len(rep) && rep[i]&0xC0 == 0xC0 {
			i += 2
		} else {
			i++
		}
		if i+10 > len(rep) {
			break
		}
		typ, l := binary.BigEndian.Uint16(rep[i:i+2]), int(binary.BigEndian.Uint16(rep[i+8:i+10]))
		i += 10
		if i+l > len(rep) {
			break
		}
		if typ == 1 && l == 4 {
			r = append(r, netip.AddrFrom4([4]byte(rep[i:i+4])))
		}
		i += l
	}
	return r, nil
}
