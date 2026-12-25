import client, { currentValue } from "external";

export function read() {
  return [
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
    client.readValue(currentValue),
  ];
}

export function withLocal(__utoo_import_key__) {
  return client.readValue(__utoo_import_key__);
}
