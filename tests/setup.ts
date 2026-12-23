process.env.WHATSAPP_BACKUP_PATH = "dummy.crypt15";
process.env.WHATSAPP_BACKUP_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
// Tests must never overwrite the clipboard of the machine running them.
process.env.WAPE_DISABLE_CLIPBOARD = "1";
