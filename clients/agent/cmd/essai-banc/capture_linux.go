//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"
)

type paquet struct {
	Interface string   `json:"interface"`
	Sortant   bool     `json:"sortant"`
	Proto     string   `json:"proto"`
	Src       string   `json:"src,omitempty"`
	Dst       string   `json:"dst,omitempty"`
	PortSrc   int      `json:"port_src,omitempty"`
	PortDst   int      `json:"port_dst,omitempty"`
	Noms      []string `json:"noms,omitempty"`
	Octets    int      `json:"octets"`
	T         int64    `json:"t"` // millisecondes depuis l'époque Unix
}

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// capture enregistre chaque paquet vu par la pile réseau du conteneur (toutes interfaces), un JSON par ligne.
func capture(args []string) {
	fs := flag.NewFlagSet("capture", flag.ExitOnError)
	sortie := fs.String("sortie", "", "fichier JSON lignes")
	_ = fs.Parse(args)
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(syscall.ETH_P_ALL)))
	if err != nil {
		log.Fatalf("capture : %v (droit NET_RAW requis)", err)
	}
	f, err := os.Create(*sortie)
	if err != nil {
		log.Fatal(err)
	}
	enc := json.NewEncoder(f)
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	go func() { <-stop; _ = f.Sync(); os.Exit(0) }()
	fmt.Println("capture prête")
	buf := make([]byte, 65536)
	for {
		n, from, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			continue
		}
		ll, ok := from.(*syscall.SockaddrLinklayer)
		if !ok || n < 14 {
			continue
		}
		ifc, _ := net.InterfaceByIndex(ll.Ifindex)
		p := paquet{Sortant: ll.Pkttype == syscall.PACKET_OUTGOING, Octets: n, T: time.Now().UnixMilli()}
		if ifc != nil {
			p.Interface = ifc.Name
		}
		decoder(&p, buf[:n])
		_ = enc.Encode(p)
		_ = f.Sync()
	}
}

func decoder(p *paquet, b []byte) {
	typ := binary.BigEndian.Uint16(b[12:14])
	var proto byte
	var charge []byte
	switch typ {
	case 0x0806:
		p.Proto = "arp"
		return
	case 0x0800:
		if len(b) < 34 {
			return
		}
		ihl := int(b[14]&0x0F) * 4
		p.Src, p.Dst = net.IP(b[26:30]).String(), net.IP(b[30:34]).String()
		proto, charge = b[23], b[14+ihl:]
	case 0x86dd:
		if len(b) < 54 {
			return
		}
		p.Src, p.Dst = net.IP(b[22:38]).String(), net.IP(b[38:54]).String()
		proto, charge = b[20], b[54:]
	default:
		p.Proto = fmt.Sprintf("ethertype-%04x", typ)
		return
	}
	switch proto {
	case 17:
		p.Proto = "udp"
		if len(charge) >= 8 {
			p.PortSrc, p.PortDst = int(binary.BigEndian.Uint16(charge[0:2])), int(binary.BigEndian.Uint16(charge[2:4]))
			if p.PortDst == 53 || p.PortSrc == 53 {
				p.Noms = nomsDNS(charge[8:])
			}
		}
	case 6:
		p.Proto = "tcp"
		if len(charge) >= 20 {
			p.PortSrc, p.PortDst = int(binary.BigEndian.Uint16(charge[0:2])), int(binary.BigEndian.Uint16(charge[2:4]))
			off := int(charge[12]>>4) * 4
			if (p.PortDst == 53 || p.PortSrc == 53) && len(charge) > off+2 {
				p.Noms = nomsDNS(charge[off+2:])
			}
		}
	case 1, 58:
		p.Proto = "icmp"
	default:
		p.Proto = fmt.Sprintf("ip-%d", proto)
	}
}

func nomsDNS(m []byte) []string {
	if len(m) < 13 {
		return nil
	}
	var nom []byte
	for i := 12; i < len(m) && m[i] != 0; i += int(m[i]) + 1 {
		if i+1+int(m[i]) > len(m) {
			return nil
		}
		if len(nom) > 0 {
			nom = append(nom, '.')
		}
		nom = append(nom, m[i+1:i+1+int(m[i])]...)
	}
	return []string{string(nom)}
}
