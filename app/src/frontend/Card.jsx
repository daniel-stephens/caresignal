// A calm box around one group of content on the settings page (issue #71):
// a light border, rounded corners and some padding, so each section reads
// as one group. Uses only @forge/react; the xcss properties are ones UI Kit
// allows on Box (border colour, width, style and radius).

import React from 'react';
import { Box, xcss } from '@forge/react';

const CARD_STYLE = xcss({
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});

export const Card = ({ children }) => (
  <Box padding="space.300" xcss={CARD_STYLE}>
    {children}
  </Box>
);
