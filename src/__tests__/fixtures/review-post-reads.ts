export function postReadBodies(head: string) {
  return {
    head: JSON.stringify({ head: { sha: head } }),
    commit: JSON.stringify([{ sha: head, parents: [], commit: { message: "Product change" }, files: [] }]),
  }
}
