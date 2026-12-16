job "github-fetch" {
  datacenters = ["dc1"]
  type        = "service"

  group "fetch" {
    count = 1

    restart {
      attempts = 10
      interval = "5m"
      delay    = "10s"
      mode     = "delay"
    }

    task "github-fetch" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 1536
      }

      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "github-runner.js"]
      }

      env {
        MONGODB_URI            = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB             = "db"
        GITHUB_MODE            = "fetch"
        FETCH_BATCH            = "100"
        FETCH_CONCURRENCY      = "2"
        GIT_CLONE_MIN_FILES    = "50"
        GIT_CLONE_TIMEOUT_MS   = "1800000"
        SLEEP_MS               = "1000"
      }
    }
  }
}
