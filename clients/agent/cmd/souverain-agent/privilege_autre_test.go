//go:build !unix

package main

import "syscall"

func sansPrivilege() *syscall.SysProcAttr { return &syscall.SysProcAttr{} }
