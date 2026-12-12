package main

import "testing"

func TestParseDiskVolumes(t *testing.T) {
	got := parseDiskVolumes(`Filesystem 1B-blocks Used Use% Mounted on
/dev/nvme1n1p2 100 30 32% /
/dev/nvme1n1p1 100 8 8% /boot/efi
trimafs 2000 1200 60% /fs
/dev/loop0 100 100 100% /snap/tool
/dev/mapper/first 100 68 68% /vol 3
/dev/mapper/first 100 68 68% /duplicate
/dev/mapper/second 100 92 92% /vol4
/dev/sda 100 - - /bad`)
	if len(got) != 2 || got[0] != (diskVolume{"/vol4", 92, 100, 92}) || got[1].Mount != "/vol 3" {
		t.Fatalf("unexpected volumes: %+v", got)
	}
}
