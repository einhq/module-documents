# Run by EiN at each setup of the module, as it is installed, updated and at every start, once: closes
# what 0.2.5 and earlier left open to whoever is not signed in, and keeps what is said of the documents
# there are from whoever has their share link.
JSON_OUTPUT=1 attrs /archive/documents | jq -e '.closedToOthers and .wordsKept' > /dev/null || {
  documents-repair --apply > /dev/null && attrs -J 'closedToOthers=true' -J 'wordsKept=true' /archive/documents
}
