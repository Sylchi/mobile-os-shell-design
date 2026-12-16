# Single-node Nomad agent for the personal OS host.
#
# Systemd owns the host services (mongod and nomad itself); Nomad owns the
# application processes via raw_exec tasks using the system runtime. No
# container runtime is involved.
datacenter = "dc1"
region     = "global"
bind_addr  = "127.0.0.1"

advertise {
  http = "127.0.0.1"
  rpc  = "127.0.0.1"
  serf = "127.0.0.1"
}

server {
  enabled          = true
  bootstrap_expect = 1
}

client {
  enabled = true
  servers = ["127.0.0.1:4647"]
  options = {
    "driver.raw_exec.enable" = "1"
  }
}
