job "world-gmail" {
  datacenters = ["dc1"]
  type        = "service"

  group "gmail" {
    count = 1

    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }

    task "world-gmail" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 1536
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "world/gmail-enrich.js"]
      }

      env {
        MONGODB_URI = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB  = "db"
        GMAIL_BATCH = "500"
      }
    }
  }
}
