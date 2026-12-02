"""Add driver notices to the existing authenticated staging WebSocket bundle."""


def patch(source):
    anchor = '        if (receipt) transaction.push({Put: {TableName: receipt.table,'
    if (source.count(anchor) != 1 or 'isTrustedConnection(connection)' not in source
            or 'message.senderType = role' not in source
            or 'userId: identity.Item.userId,' not in source):
        raise ValueError('Authenticated staging support bundle required')
    addition = """        if (process.env.DRIVER_INBOX_TABLE) transaction.push(...require('../utils/driver-inbox').supportReply(
            sessionRecord, chatMessageItem, process.env.DRIVER_INBOX_TABLE, process.env.SUPPORT_LIFECYCLE_TABLE,
            transaction[0].Update));
"""
    return source.replace(anchor, addition + anchor, 1)
