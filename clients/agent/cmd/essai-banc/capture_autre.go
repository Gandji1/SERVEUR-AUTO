//go:build !linux

package main

import "log"

func capture([]string) { log.Fatal("la capture n'existe que sous Linux") }
