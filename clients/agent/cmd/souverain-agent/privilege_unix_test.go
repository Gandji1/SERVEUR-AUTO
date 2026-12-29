//go:build unix

package main

import "syscall"

// sansPrivilege lance le processus sous l'utilisateur « nobody » (65534).
func sansPrivilege() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
}
