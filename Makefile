# qnx-microgrid-shield - top-level Makefile
#
# Windows 11 (cmd.exe):
#   E:\qnx800\qnxsdp-env.bat
#   cd /d E:\qnx-microgrid-shield
#   make                      -> bin\grid_resmgr  bin\protection_relay  bin\fault_sim
#   make deploy               -> scp the binaries to the QEMU target (port 2222)
#   make clean
#
# Also works unchanged from a Linux host with the SDP environment sourced.
# Overrides:  make deploy SSH_HOST=192.168.122.50 SSH_PORT=22 SSH_KEY=C:\Users\me\.ssh\qnx_vm

CC        := qcc
TARGET    := -Vgcc_ntox86_64
CFLAGS    := $(TARGET) -O2 -Wall -Wextra -std=gnu11 $(EXTRA_CFLAGS)
LDFLAGS   := $(EXTRA_LDFLAGS)
LDLIBS    := -lm

SRC_DIR   := src
BIN_DIR   := bin
BINS      := $(BIN_DIR)/grid_resmgr $(BIN_DIR)/protection_relay $(BIN_DIR)/fault_sim
HEADERS   := $(SRC_DIR)/microgrid.h

# Target connection (QEMU user-mode networking forwards host 2222 -> guest 22)
SSH_USER  ?= root
SSH_HOST  ?= localhost
SSH_PORT  ?= 2222
SSH_KEY   ?=
REMOTE_DIR ?= mg

ifeq ($(OS),Windows_NT)
  # Force cmd.exe so the recipes behave identically with or without an
  # sh.exe somewhere on PATH.
  SHELL      := cmd.exe
  NULLDEV    := NUL
  RM_BINS     = del /Q /F $(subst /,\,$(BINS)) 2>NUL
  MKDIR_BIN   = if not exist $(BIN_DIR) mkdir $(BIN_DIR)
else
  NULLDEV    := /dev/null
  RM_BINS     = rm -f $(BINS)
  MKDIR_BIN   = mkdir -p $(BIN_DIR)
endif

# MAC/cipher pinned for OpenSSH <-> QNX sshd under QEMU TCG (override: make deploy SSH_COMPAT=)
SSH_COMPAT ?= -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr
SSH_OPTS  := -o StrictHostKeyChecking=no -o UserKnownHostsFile=$(NULLDEV) -o LogLevel=ERROR $(SSH_COMPAT)
ifneq ($(strip $(SSH_KEY)),)
  SSH_OPTS += -i $(SSH_KEY)
endif

.PHONY: all clean deploy info

all: $(BINS)

$(BIN_DIR)/%: $(SRC_DIR)/%.c $(HEADERS)
	@$(MKDIR_BIN)
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS) $(LDLIBS)

deploy: all
	ssh $(SSH_OPTS) -p $(SSH_PORT) $(SSH_USER)@$(SSH_HOST) "mkdir -p $(REMOTE_DIR)"
	scp $(SSH_OPTS) -P $(SSH_PORT) $(BINS) scripts/run_demo.sh $(SSH_USER)@$(SSH_HOST):$(REMOTE_DIR)/
	ssh $(SSH_OPTS) -p $(SSH_PORT) $(SSH_USER)@$(SSH_HOST) "chmod 755 $(REMOTE_DIR)/grid_resmgr $(REMOTE_DIR)/protection_relay $(REMOTE_DIR)/fault_sim $(REMOTE_DIR)/run_demo.sh && ls -l $(REMOTE_DIR)"

clean:
	-$(RM_BINS)

info:
	@echo CC=$(CC) CFLAGS=$(CFLAGS)
	@echo target=$(SSH_USER)@$(SSH_HOST):$(SSH_PORT) dir=$(REMOTE_DIR)
