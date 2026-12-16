job "world-wiki" {
  datacenters = ["dc1"]
  type        = "service"

  group "wiki-0" {
    count = 1
    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }
    task "world-wiki-0" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 2048
      }
      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "world/wiki-enrich.js"]
      }
      env {
        MONGODB_URI    = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB     = "db"
        WORLD_SHARDS   = "4"
        WORLD_SHARD    = "0"
        WORLD_BATCH    = "500"
        WORLD_IDLE_MS  = "10000"
      }
    }
  }

  group "wiki-1" {
    count = 1
    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }
    task "world-wiki-1" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 2048
      }
      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "world/wiki-enrich.js"]
      }
      env {
        MONGODB_URI    = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB     = "db"
        WORLD_SHARDS   = "4"
        WORLD_SHARD    = "1"
        WORLD_BATCH    = "500"
        WORLD_IDLE_MS  = "10000"
      }
    }
  }

  group "wiki-2" {
    count = 1
    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }
    task "world-wiki-2" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 2048
      }
      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "world/wiki-enrich.js"]
      }
      env {
        MONGODB_URI    = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB     = "db"
        WORLD_SHARDS   = "4"
        WORLD_SHARD    = "2"
        WORLD_BATCH    = "500"
        WORLD_IDLE_MS  = "10000"
      }
    }
  }

  group "wiki-3" {
    count = 1
    restart {
      attempts = 20
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }
    task "world-wiki-3" {
      driver = "raw_exec"
      user   = "ken"

      resources {
        cpu    = 500
        memory = 2048
      }
      config {
        command = "/usr/bin/env"
        args    = ["-C", "/home/ken/mobile-os-shell-design/ingest", "/home/ken/mobile-os-shell-design/bin/msr", "world/wiki-enrich.js"]
      }
      env {
        MONGODB_URI    = "mongodb://127.0.0.1:27017/?replicaSet=rs0"
        MONGODB_DB     = "db"
        WORLD_SHARDS   = "4"
        WORLD_SHARD    = "3"
        WORLD_BATCH    = "500"
        WORLD_IDLE_MS  = "10000"
      }
    }
  }
}
