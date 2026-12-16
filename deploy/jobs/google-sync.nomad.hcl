job "google-sync" {
  datacenters = ["dc1"]
  type        = "service"

  group "sync" {
    count = 1

    restart {
      attempts = 10
      interval = "10m"
      delay    = "60s"
      mode     = "delay"
    }

    task "google-sync" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 2048
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "google-runner.js"]
      }

      env {
        MONGODB_URI = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB  = "db"
        SLEEP_MS    = "300000"
      }
    }
  }
}
