job "orbit-server" {
  datacenters = ["dc1"]
  type        = "service"

  group "server" {
    count = 1

    restart {
      attempts = 10
      interval = "5m"
      delay    = "5s"
      mode     = "delay"
    }

    task "orbit-server" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 1024
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design", "/home/ken/mobile-os-shell-design/bin/msr", "server/server.mjs"]
      }

      env {
        HOST                  = "127.0.0.1"
        PORT                  = "3000"
        ORBIT_WEB_PROXY_PORT  = "3001"
        MONGODB_URI           = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB            = "db"
      }
    }
  }
}
