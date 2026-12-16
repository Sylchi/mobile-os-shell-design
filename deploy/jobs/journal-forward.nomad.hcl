job "journal-forward" {
  datacenters = ["dc1"]
  type        = "service"

  group "forward" {
    count = 1

    restart {
      attempts = 10
      interval = "5m"
      delay    = "5s"
      mode     = "delay"
    }

    task "journal-forward" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 200
        memory = 512
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design", "/home/ken/mobile-os-shell-design/bin/msr", "ingest/journal-forward.mjs"]
      }

      env {
        MONGODB_URI = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB  = "db"
      }
    }
  }
}
