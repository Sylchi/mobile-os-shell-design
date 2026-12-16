job "github-discover" {
  datacenters = ["dc1"]
  type        = "service"

  group "discover" {
    count = 1

    restart {
      attempts = 10
      interval = "5m"
      delay    = "10s"
      mode     = "delay"
    }

    task "github-discover" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 1024
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "github-runner.js"]
      }

      env {
        MONGODB_URI                  = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB                   = "db"
        GITHUB_MODE                  = "discover"
        DISCOVER_BATCH               = "2000"
        SEED_BATCH                   = "500"
        METADATA_BATCH               = "1000"
        GITHUB_CORE_MIN_INTERVAL_MS  = "1000"
        GITHUB_SEARCH_MIN_INTERVAL_MS = "2200"
        SLEEP_MS                     = "1000"
      }
    }
  }
}
