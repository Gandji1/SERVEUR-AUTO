//go:build windows

package amont

import (
	"context"
	"net"
	"net/netip"
	"os/exec"
	"strings"
	"time"
)

func init() {
	decouverteSysteme = func() []string {
		ctx, annuler := context.WithTimeout(context.Background(), 5*time.Second)
		defer annuler()
		out, err := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"(Get-DnsClientServerAddress -AddressFamily IPv4).ServerAddresses").Output()
		if err != nil {
			return nil
		}
		var r []string
		for _, l := range strings.Fields(string(out)) {
			if a, err := netip.ParseAddr(l); err == nil && !a.IsLoopback() && !a.IsUnspecified() {
				r = append(r, net.JoinHostPort(a.String(), "53"))
			}
		}
		return r
	}
}
