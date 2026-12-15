ALTER TABLE `nodes` ADD COLUMN `is_local` TINYINT(1) NOT NULL DEFAULT 0;
UPDATE `nodes` SET `is_local` = 1 WHERE `id` = 1;

CREATE TABLE IF NOT EXISTS `mounts` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `uuid` CHAR(36) NOT NULL UNIQUE,
  `name` VARCHAR(191) NOT NULL UNIQUE,
  `description` TEXT NULL,
  `source` VARCHAR(255) NOT NULL,
  `target` VARCHAR(255) NOT NULL,
  `read_only` TINYINT(1) NOT NULL DEFAULT 0,
  `user_mountable` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `mount_node` (
  `mount_id` INT UNSIGNED NOT NULL,
  `node_id` INT UNSIGNED NOT NULL,
  PRIMARY KEY (`mount_id`, `node_id`),
  CONSTRAINT `fk_mount_node_mount` FOREIGN KEY (`mount_id`) REFERENCES `mounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_mount_node_node` FOREIGN KEY (`node_id`) REFERENCES `nodes` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `mount_egg` (
  `mount_id` INT UNSIGNED NOT NULL,
  `egg_id` INT UNSIGNED NOT NULL,
  PRIMARY KEY (`mount_id`, `egg_id`),
  CONSTRAINT `fk_mount_egg_mount` FOREIGN KEY (`mount_id`) REFERENCES `mounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_mount_egg_egg` FOREIGN KEY (`egg_id`) REFERENCES `eggs` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `mount_server` (
  `mount_id` INT UNSIGNED NOT NULL,
  `server_id` INT UNSIGNED NOT NULL,
  PRIMARY KEY (`mount_id`, `server_id`),
  CONSTRAINT `fk_mount_server_mount` FOREIGN KEY (`mount_id`) REFERENCES `mounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_mount_server_server` FOREIGN KEY (`server_id`) REFERENCES `servers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
