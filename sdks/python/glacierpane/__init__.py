"""Glacierpane SDK for Python. See docs/DESIGN.md in the Glacierpane repository."""

from .view import TrendView
from .undo import Action, UndoStack
from .app import PROTOCOL_VERSION, SDK_VERSION, App
from .audio import AudioBuffer, AudioError, ClientAudio
from .files import FolderEntry, file_name, read_file, read_folder, safe_file_name, write_file
from .folder import app_folder
from .work import Work
from .datablock import DataBlock, create_blob
from .components import (
    Button, Card, Chart, Checkbox, Column, DragRegion, El, Icon, Label, Row, Separator,
    Spacer, Table, Tabs, TextField, Trend, WindowControls, token, PointEvent, DragEvent,
    buffer, data, GroupedList, ProgressBar, Dialog, Player, TextCompare, Barcode, Image, ZoomView, TitleBar, Panel,
    FileField, Status, SettingsPage, SettingsSection,
)

__all__ = [
    "App", "PROTOCOL_VERSION", "SDK_VERSION", "El", "token",
    "Column", "Row", "Card", "Spacer", "Separator", "Label", "Icon",
    "Button", "TextField", "Checkbox", "Tabs", "DragRegion", "WindowControls",
    "Table", "Chart", "Trend", "PointEvent", "DragEvent", "buffer",
    "ClientAudio", "AudioBuffer", "AudioError", "FolderEntry", "read_folder", "read_file", "write_file", "DataBlock", "create_blob",
    "TrendView", "Action", "UndoStack", "data", "GroupedList", "ProgressBar", "Dialog", "Player", "TextCompare",
    "Barcode", "Image", "ZoomView",
    "TitleBar", "Panel",
    "FileField", "Status", "SettingsPage", "SettingsSection", "Work", "app_folder", "file_name", "safe_file_name",
]
