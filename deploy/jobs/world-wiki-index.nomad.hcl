job "world-wiki-index" {
  datacenters = ["dc1"]
  type        = "service"

  group "wiki-index" {
    count = 1
    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }
    task "wiki-index" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 1000
        memory = 4096
      }
      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design", "/usr/bin/node", "ingest/wiki-index.js"]
      }
      env {
        MONGODB_URI    = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB     = "db"
        WIKI_SAMPLE    = "20000"
        WIKI_BATCH     = "2000"
        WIKI_IDLE_MS   = "300000"
        WIKI_COUNTS    = "1"
      }
    }
  }
}
