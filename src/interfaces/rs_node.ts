export type RSItem = {
  body?: string | object | ArrayBuffer | ArrayBufferView | false;
  contentType?: string;
  contentLength?: number;
  revision?: string;
  timestamp?: number;
  itemsMap?: { [key: string]: any; };
  previousBody?: string | object | ArrayBuffer | ArrayBufferView | false;
  previousContentType?: string;
}

export type RSNode = {
  path: string;
  common?: RSItem;
  local?: RSItem;
  remote?: RSItem;
  push?: RSItem;
  /**
   * The last PUT whose outcome is unknown (e.g. its response was lost). Unlike
   * `push`, it does not mark a request as being in flight.
   */
  unconfirmedPush?: RSItem;
};

export type RSNodes = {
  [key: string]: RSNode;
};

export type ProcessNodes = {
  (nodePaths: string[], nodes: RSNodes): RSNodes;
}
