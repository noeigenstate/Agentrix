// Whether the owner's keys go to the file list or a text field of the left column on screen. A hidden project's column keeps its focus for a moment.
function busyInColumn() {
  const at = document.activeElement;
  return !!at?.closest('.focus-sidebar') && at.matches('[role="tree"], [role="treeitem"], input, textarea') && at.checkVisibility();
}

// Whether a pane that would take the focus leaves it with the keys the owner uses in the left column. before: whether the pane was the one in use when it
// last looked, null for one just drawn. Only a pane that was there and not in use (false) is one the owner now turns to; any other came back by itself.
export const leftToColumn = (before: boolean | null) => before !== false && busyInColumn();
